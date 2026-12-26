// ============================================================
// Nenio Memory Lite（对话记忆精简）
// 目标：聊天变长后，用一条滚动摘要替换旧消息，降低每轮 token 开销。
//
// 设计（刻意保持简单）：
//   - 每个聊天只存一条摘要 + 一个边界指纹（最后一条被总结的消息）
//   - 手动点“压缩旧消息…”：先弹窗预览即将发送的 prompt，确认后才调用
//     ctx.generateRaw（只发这段 prompt，不带聊天历史和世界书）
//   - 生成前拦截器按指纹找到边界，把边界及之前的消息换成一条 system 摘要
//   - 删楼/编辑靠指纹自动对齐；边界消息被删则清空摘要重新来
// ============================================================

// --------------- 常量 ---------------

/** 模块名，用于 extensionSettings 与 chatMetadata 的 key */
const MODULE_NAME = "memory_lite";
/** 拦截器函数名，注册到 globalThis 上，需与 manifest.json 一致 */
const INTERCEPTOR_NAME = "memoryLiteInterceptor";
/** 设置面板模板名 */
const TEMPLATE_NAME = "settings";
const LOG_PREFIX = "[MemoryLite]";
/** 摘要消息的标记前缀 */
const MARKER_PREFIX = "【对话摘要】";
const SUMMARY_NAME = "Memory Summary";
/**
 * ST 里“以 system 身份发送一条消息”的官方标记。
 * openai.js 的 setOpenAIMessages 看到 extra.type === "narrator" 会把 role 改成 system，
 * 且 names_behavior = CONTENT 时不再给正文加“名字: ”前缀。
 */
const SYSTEM_MESSAGE_TYPE = "narrator";
const FALLBACK_FOLDER = "third-party/NenioMemoryLite";
const STATE_VERSION = 1;

/** 单条消息进入总结 prompt 时的截断长度（字符） */
const MAX_MESSAGE_CHARS = 1200;
/** 单次压缩的对话正文总预算（字符），超了只取最早一段，剩下的下次再压 */
const MAX_TRANSCRIPT_CHARS = 32000;
/** 已有摘要进入 prompt 的长度上限（字符） */
const MAX_SUMMARY_CHARS = 1200;
/** 生成摘要时给模型的回复长度上限（token） */
const SUMMARY_RESPONSE_TOKENS = 1200;

const DEFAULT_PROMPT =
    "你在为一段角色扮演对话维护长期记忆。请把【已有摘要】和【新增对话】合并成一份新的记忆摘要：" +
    "按时间顺序保留关键事件、人物关系变化、当前目标与进展、承诺与伏笔、重要设定和当前场景状态，" +
    "不要遗漏已有摘要里仍然重要的信息。总长度控制在 1200 字以内。";

const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    keepRecent: 6,
    customPrompt: "",
});

// --------------- 模块状态 ---------------

let settings = null;
let initialized = false;
/** 是否正在生成摘要（防并发） */
let processing = false;
let refreshTimer = null;

// --------------- 小工具 ---------------

function log(...args) {
    console.log(LOG_PREFIX, ...args);
}

function warn(...args) {
    console.warn(LOG_PREFIX, ...args);
}

function getContext() {
    if (typeof SillyTavern !== "undefined" && typeof SillyTavern.getContext === "function") {
        return SillyTavern.getContext();
    }
    if (typeof window !== "undefined" && typeof window.SillyTavern?.getContext === "function") {
        return window.SillyTavern.getContext();
    }
    throw new Error("SillyTavern context unavailable");
}

/** 从模块路径推断扩展目录（供 renderExtensionTemplateAsync 加载模板） */
function getExtensionFolder() {
    try {
        if (typeof import.meta?.url === "string" && import.meta.url) {
            const path = decodeURIComponent(new URL(import.meta.url).pathname);
            const marker = "/extensions/";
            const index = path.lastIndexOf(marker);
            if (index >= 0) {
                const relative = path.slice(index + marker.length).replace(/\/+$/, "");
                const folder = relative.replace(/\/index\.js$/i, "");
                if (folder && folder !== relative) return folder;
            }
        }
    } catch (error) {
        warn("无法从模块路径推断扩展目录：", error);
    }
    return FALLBACK_FOLDER;
}

// --------------- 设置 ---------------

function getSettings() {
    const ctx = getContext();
    const store = ctx.extensionSettings;
    if (!store[MODULE_NAME] || typeof store[MODULE_NAME] !== "object") {
        store[MODULE_NAME] = {};
    }
    const saved = store[MODULE_NAME];
    for (const [key, fallback] of Object.entries(DEFAULT_SETTINGS)) {
        if (saved[key] === undefined) saved[key] = fallback;
    }
    saved.enabled = Boolean(saved.enabled);
    saved.keepRecent = Math.max(0, Math.floor(Number(saved.keepRecent) || 0));
    saved.customPrompt = String(saved.customPrompt || "");
    return saved;
}

function saveSettings() {
    const ctx = getContext();
    if (typeof ctx.saveSettingsDebounced === "function") {
        ctx.saveSettingsDebounced();
    } else if (typeof window !== "undefined" && typeof window.saveSettingsDebounced === "function") {
        window.saveSettingsDebounced();
    }
}

// --------------- 聊天状态 ---------------

/**
 * 获取当前聊天的摘要状态
 * 结构：{ version, summary, through }
 *   summary - 当前滚动摘要
 *   through - 最后一条被总结的消息的边界 { fp, key, index }
 */
function getChatState() {
    const ctx = getContext();
    const meta = ctx.chatMetadata ?? ctx.chat_metadata ?? {};
    if (!meta[MODULE_NAME] || typeof meta[MODULE_NAME] !== "object") {
        meta[MODULE_NAME] = { version: STATE_VERSION, summary: "", through: null };
    }
    const state = meta[MODULE_NAME];
    if (typeof state.summary !== "string") state.summary = "";
    if (state.through !== null && typeof state.through !== "object") state.through = null;
    return state;
}

/** 只读取已有状态，不创建（用于拦截器和界面刷新，避免给没压缩过的聊天写入空状态） */
function peekChatState() {
    const ctx = getContext();
    const meta = ctx.chatMetadata ?? ctx.chat_metadata ?? {};
    const state = meta[MODULE_NAME];
    if (!state || typeof state !== "object") return { summary: "", through: null };
    return state;
}

async function saveChatMetadata() {
    const ctx = getContext();
    if (typeof ctx.saveMetadata === "function") {
        await ctx.saveMetadata();
        return;
    }
    if (typeof window !== "undefined" && typeof window.saveMetadata === "function") {
        await window.saveMetadata();
    }
}

// --------------- 消息指纹与边界定位 ---------------

/** 是否可被压缩：跳过系统消息和摘要消息本身 */
function isCompressible(message) {
    if (!message) return false;
    if (message.is_system) return false;
    if (message.extra?.[MODULE_NAME]?.isPromptCapsule) return false;
    return true;
}

/** FNV-1a 32 位哈希，给正文生成短指纹 */
function hashString(str) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
        hash ^= str.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(36);
}

/** 粗指纹：发送时间 + 发送者 + 角色方向。正文被编辑后仍可用来兜底匹配 */
function keyOf(message) {
    return `${String(message?.send_date ?? "")}\u0001${String(message?.name ?? "")}\u0001${message?.is_user ? "u" : "c"}`;
}

/** 精确指纹：粗指纹 + 正文长度 + 正文哈希 */
function fpOf(message) {
    const body = String(message?.mes ?? "");
    return `${keyOf(message)}\u0001${body.length}\u0001${hashString(body)}`;
}

/** 从候选里挑出离期望值最近的一个 */
function pickNearest(candidates, expected) {
    let best = candidates[0];
    let bestDistance = Math.abs(best - expected);
    for (const candidate of candidates) {
        const distance = Math.abs(candidate - expected);
        if (distance < bestDistance) {
            best = candidate;
            bestDistance = distance;
        }
    }
    return best;
}

/**
 * 按指纹找到边界消息在当前 chat 里的下标
 * 先精确匹配正文指纹；正文被编辑过时退化为粗指纹匹配，且只在候选唯一时采用。
 * 找不到返回 -1。
 */
function findBoundaryIndex(chat, through) {
    if (!through || !through.fp) return -1;

    const expected = Number.isInteger(through.index) ? through.index : chat.length - 1;
    const exact = [];
    for (let i = 0; i < chat.length; i++) {
        if (!isCompressible(chat[i])) continue;
        if (fpOf(chat[i]) === through.fp) exact.push(i);
    }
    if (exact.length) return pickNearest(exact, expected);

    if (!through.key) return -1;
    let found = -1;
    let count = 0;
    for (let i = 0; i < chat.length; i++) {
        if (!isCompressible(chat[i])) continue;
        if (keyOf(chat[i]) === through.key) {
            found = i;
            count += 1;
        }
    }
    return count === 1 ? found : -1;
}

/** 创建用于替换上下文的摘要虚拟消息 */
function makeSummaryMessage(summary) {
    return {
        name: SUMMARY_NAME,
        is_user: false,
        // 刻意不设 is_system：ST 在 Generate 开头会过滤掉 is_system 消息，
        // 这里改用 extra.type = "narrator" 让它以 system 身份进入提示词。
        is_system: false,
        mes: `${MARKER_PREFIX}\n${summary}`,
        send_date: Date.now(),
        extra: {
            type: SYSTEM_MESSAGE_TYPE,
            [MODULE_NAME]: { isPromptCapsule: true },
        },
    };
}

// --------------- 压缩计划与提示词 ---------------

/**
 * 规划本次压缩
 * - 边界之后、且不是最近 keepRecent 条的消息才参与
 * - 按正文预算从最早的消息开始取，剩下的留到下次
 */
function planCompression(chat, state, keepRecent) {
    const boundary = state.summary ? findBoundaryIndex(chat, state.through) : -1;

    const pending = [];
    for (let i = boundary + 1; i < chat.length; i++) {
        if (isCompressible(chat[i])) pending.push({ index: i, message: chat[i] });
    }

    const keep = Math.max(0, Math.floor(Number(keepRecent) || 0));
    const candidates = pending.slice(0, Math.max(0, pending.length - keep));

    const selected = [];
    let used = 0;
    for (const item of candidates) {
        // 预算按“去掉 HTML 后的纯文本”算，和实际拼进 prompt 的内容一致
        const cost = Math.min(flattenForPrompt(item.message.mes).length, MAX_MESSAGE_CHARS) + 24;
        if (selected.length > 0 && used + cost > MAX_TRANSCRIPT_CHARS) break;
        selected.push(item);
        used += cost;
    }

    const last = selected[selected.length - 1] || null;
    return {
        pendingCount: pending.length,
        keepCount: Math.min(keep, pending.length),
        selected,
        throughAfter: last
            ? { fp: fpOf(last.message), key: keyOf(last.message), index: last.index }
            : null,
    };
}

// --------------- 文本清洗 ---------------

const NAMED_ENTITIES = Object.freeze({
    nbsp: " ",
    amp: "&",
    lt: "<",
    gt: ">",
    quot: "\"",
    apos: "'",
});

function codePointToString(code) {
    if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return null;
    try {
        return String.fromCodePoint(code);
    } catch (error) {
        return null;
    }
}

/** 解码常见 HTML 实体（不依赖 DOM） */
function decodeHtmlEntities(text) {
    return String(text).replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, code) => {
        const lower = code.toLowerCase();
        if (lower.startsWith("#x")) return codePointToString(parseInt(lower.slice(2), 16)) ?? match;
        if (lower.startsWith("#")) return codePointToString(parseInt(lower.slice(1), 10)) ?? match;
        return NAMED_ENTITIES[lower] ?? match;
    });
}

/**
 * 把带 HTML / 样式 / markdown 装饰的消息压成纯文本。
 *
 * ST 里的消息常常整条套着 HTML 模板（表格、内联 style、头像 img），
 * 真实对话只占几个百分点。这些标记进总结 prompt 只会白占字符预算、
 * 干扰摘要，还可能被模型原样抄进摘要（摘要作为 system 消息每轮都发）。
 *
 * 只用于进 prompt 的文本和摘要输出；原始消息与指纹（fpOf/keyOf）不受影响。
 */
function flattenForPrompt(text) {
    let body = String(text ?? "");
    // 样式/脚本块连同内容一起丢掉
    body = body.replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
    // 图片只保留 alt（通常是空的头像占位），其余直接丢
    body = body.replace(/<img\b[^>]*\balt\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi, (_, doubleQuoted, singleQuoted) => ` ${doubleQuoted ?? singleQuoted ?? ""} `);
    body = body.replace(/<img\b[^>]*>/gi, " ");
    // 换行与块级标签转成换行，避免前后文字粘在一起
    body = body.replace(/<br\s*\/?>/gi, "\n");
    body = body.replace(/<\/?(?:div|p|tr|td|th|li|ul|ol|table|tbody|thead|tfoot|blockquote|h[1-6]|section|article|header|footer|details|summary)\b[^>]*>/gi, "\n");
    // 其余标签连同属性一起删掉，只留标签之间的文字
    body = body.replace(/<\/?[a-zA-Z][^>]*>/g, " ");
    // 标签删完再解实体，避免 &lt;div&gt; 这类正文被误当标签删掉
    body = decodeHtmlEntities(body);
    // markdown 装饰：引用前缀、强调、行内代码标记
    body = body.replace(/^[ \t]*>[ \t]?/gm, "");
    body = body.replace(/\*\*|__|~~|`/g, "");
    // 折叠空白
    body = body.replace(/[ \t\u00a0]+/g, " ");
    body = body.replace(/ *\n */g, "\n");
    body = body.replace(/\n{3,}/g, "\n\n");
    return body.trim();
}

/** 截断过长的单条消息（先压掉格式噪音，再按纯文本截断） */
function clipMessageText(text) {
    const body = flattenForPrompt(text);
    if (body.length <= MAX_MESSAGE_CHARS) return body;
    return `${body.slice(0, MAX_MESSAGE_CHARS)}…（已省略 ${body.length - MAX_MESSAGE_CHARS} 字）`;
}

/** 已有摘要超长时保留最近的一段 */
function clipSummary(text) {
    const body = String(text ?? "").trim();
    if (body.length <= MAX_SUMMARY_CHARS) return body;
    return `（更早内容已省略）\n${body.slice(-MAX_SUMMARY_CHARS)}`;
}

function getPersonaNames() {
    const ctx = getContext();
    return {
        user: ctx.name1 || "User",
        character: ctx.name2 || "Character",
    };
}

/** 构建总结提示词（预览弹窗里显示的就是这段文本） */
function buildSummaryPrompt(existingSummary, selected, customPrompt) {
    const instruction = String(customPrompt || "").trim() || DEFAULT_PROMPT;
    const names = getPersonaNames();

    let transcript = "";
    for (const item of selected) {
        const message = item.message;
        const sender = message.is_user ? names.user : (message.name || names.character);
        transcript += `${sender}: ${clipMessageText(message.mes)}\n`;
    }

    const parts = [instruction];
    const old = String(existingSummary || "").trim();
    if (old) parts.push(`【已有摘要】\n${clipSummary(old)}`);
    parts.push(`【新增对话】\n${transcript.trimEnd()}`);
    parts.push("请只输出更新后的摘要正文。");
    return parts.join("\n\n");
}

// --------------- 调用模型 ---------------

/**
 * 生成摘要：走当前对话的 API 连接，只发送这一段 prompt
 * generateRaw 不会带聊天历史、角色卡、世界书（systemPrompt 为空），
 * 因此长对话下这次请求的大小只取决于 prompt 本身。
 */
async function generateSummary(prompt) {
    const ctx = getContext();
    if (typeof ctx.generateRaw !== "function") {
        throw new Error("当前 SillyTavern 版本不支持 generateRaw，无法生成摘要");
    }
    const result = await ctx.generateRaw({ prompt, responseLength: SUMMARY_RESPONSE_TOKENS });
    // 模型偶尔会把格式标记抄进摘要；摘要会作为 system 消息每轮发送，这里统一压成纯文本
    const summary = flattenForPrompt(result);
    if (!summary) throw new Error("模型返回了空摘要");
    return summary;
}

// --------------- 状态显示 ---------------

function getStats(chat, state) {
    const boundary = state.summary ? findBoundaryIndex(chat, state.through) : -1;
    let covered = 0;
    let pending = 0;
    for (let i = 0; i < chat.length; i++) {
        if (!isCompressible(chat[i])) continue;
        if (i <= boundary) covered += 1;
        else pending += 1;
    }
    return { covered, pending, boundary };
}

function setStatus(text, type = "info") {
    const box = document.getElementById("ml_status");
    if (!box) return;
    box.textContent = String(text ?? "");
    box.className = `ml-status ${type}`;
}

function refreshUi() {
    settings = settings || getSettings();
    const ctx = getContext();
    const chat = ctx.chat || [];
    const state = peekChatState();
    const { covered, pending } = getStats(chat, state);

    const coveredEl = document.getElementById("ml_stat_covered");
    if (coveredEl) coveredEl.textContent = String(covered);
    const pendingEl = document.getElementById("ml_stat_pending");
    if (pendingEl) pendingEl.textContent = String(pending);

    const summaryBox = document.getElementById("ml_summary");
    if (summaryBox && document.activeElement !== summaryBox && summaryBox.value !== state.summary) {
        summaryBox.value = state.summary;
    }

    const compressBtn = document.getElementById("ml_btn_compress");
    if (compressBtn) compressBtn.disabled = processing;
}

// --------------- 预览弹窗 ---------------

function closePromptPreview() {
    const modal = document.getElementById("ml_modal");
    if (modal) modal.remove();
}

/**
 * 展示即将发送给模型的总结请求
 * 确认后才执行 onConfirm，取消则什么都不发
 */
function showPromptPreview(prompt, count, onConfirm) {
    closePromptPreview();

    const backdrop = document.createElement("div");
    backdrop.id = "ml_modal";
    backdrop.className = "ml-modal-backdrop";
    backdrop.innerHTML = `
        <div class="ml-modal" role="dialog" aria-modal="true" aria-label="总结请求预览">
            <div class="ml-modal-title" id="ml_modal_title"></div>
            <div class="ml-modal-hint">将通过当前对话的 API 连接，作为一条 user 消息发送；不包含聊天历史、角色卡和世界书。</div>
            <pre class="ml-modal-preview" id="ml_modal_preview"></pre>
            <div class="ml-modal-actions">
                <button class="menu_button" id="ml_modal_confirm" type="button">确认发送</button>
                <button class="menu_button" id="ml_modal_cancel" type="button">取消</button>
            </div>
        </div>`;
    document.body.appendChild(backdrop);

    const title = document.getElementById("ml_modal_title");
    if (title) title.textContent = `即将发送给模型的总结请求（本次压缩 ${count} 条消息）`;
    const preview = document.getElementById("ml_modal_preview");
    if (preview) preview.textContent = prompt;

    document.getElementById("ml_modal_confirm")?.addEventListener("click", async () => {
        closePromptPreview();
        await onConfirm();
    });
    document.getElementById("ml_modal_cancel")?.addEventListener("click", () => {
        closePromptPreview();
        setStatus("已取消，本次没有发送任何请求。", "info");
    });
}

// --------------- 压缩流程 ---------------

async function resetSummary(state, statusText, statusType = "info") {
    state.summary = "";
    state.through = null;
    if (statusText) setStatus(statusText, statusType);
    try {
        await saveChatMetadata();
    } catch (error) {
        warn("保存摘要状态失败:", error);
    }
    refreshUi();
}

async function onCompressClick() {
    if (processing) return;
    settings = getSettings();
    const ctx = getContext();
    const chat = ctx.chat || [];
    const state = getChatState();

    // 摘要还在但边界消息找不到：先清空，否则不知道摘要覆盖到哪里
    if (state.summary && findBoundaryIndex(chat, state.through) < 0) {
        await resetSummary(state, "摘要对应的边界消息已不存在，已清空旧摘要，请重新压缩。", "error");
    }

    const plan = planCompression(chat, state, settings.keepRecent);
    if (!plan.selected.length) {
        setStatus(
            `没有可压缩的消息：未压缩 ${plan.pendingCount} 条，其中最近 ${plan.keepCount} 条保留原文。`,
            "info",
        );
        return;
    }

    const prompt = buildSummaryPrompt(state.summary, plan.selected, settings.customPrompt);
    showPromptPreview(prompt, plan.selected.length, () => runCompression(prompt, plan));
}

async function runCompression(prompt, plan) {
    if (processing) return;
    processing = true;
    refreshUi();

    const state = getChatState();
    const chatRef = getContext().chat;
    setStatus(`正在生成摘要（压缩 ${plan.selected.length} 条消息）...`, "info");

    try {
        const summary = await generateSummary(prompt);

        // 生成期间切换了聊天：丢弃结果，避免写错聊天
        if (getContext().chat !== chatRef || getChatState() !== state) {
            setStatus("聊天已切换，本次摘要已丢弃。", "error");
            return;
        }

        state.summary = summary;
        state.through = plan.throughAfter;
        await saveChatMetadata();
        setStatus(`已更新摘要：本次压缩了 ${plan.selected.length} 条消息。`, "success");
    } catch (error) {
        warn("Summary failed:", error);
        setStatus(`生成摘要失败：${error?.message || error}`, "error");
    } finally {
        processing = false;
        refreshUi();
    }
}

// --------------- 手动保存 / 清空摘要 ---------------

async function onSaveSummaryClick() {
    const box = document.getElementById("ml_summary");
    const value = String(box?.value ?? "").trim();
    const state = getChatState();

    if (!value) {
        await resetSummary(state, "摘要已清空。", "info");
        return;
    }

    state.summary = value;
    await saveChatMetadata();
    refreshUi();
    if (!state.through) {
        setStatus("已保存摘要文本，但还没有覆盖范围；点“压缩旧消息…”生成一次后才会用于替换。", "info");
    } else {
        setStatus("摘要已保存。", "success");
    }
}

async function onClearClick() {
    await resetSummary(getChatState(), "摘要已清空。", "info");
}

// --------------- 拦截器 ---------------

function isLiveChatArray(chat) {
    try {
        return chat === (getContext().chat || []);
    } catch (error) {
        return false;
    }
}

/**
 * SillyTavern 的 generate_interceptor
 * 生成前触发：按指纹找到摘要边界，把边界及之前的消息替换成一条 system 摘要消息。
 * 注意：ST 传入的是 coreChat 副本，原地 splice 是安全的；这里仍做一次防御检查。
 */
globalThis[INTERCEPTOR_NAME] = async function memoryLiteInterceptor(chat, contextSize, abort, type) {
    try {
        if (type === "quiet") return;
        settings = getSettings();
        if (!settings.enabled) return;

        const state = peekChatState();
        if (!state.summary) return;

        if (isLiveChatArray(chat)) {
            warn("拦截器收到的是真实聊天数组，已跳过替换以避免损坏聊天记录。");
            return;
        }

        const boundary = findBoundaryIndex(chat, state.through);
        if (boundary < 0) {
            await resetSummary(state, "摘要对应的边界消息已不存在，摘要已清空，请重新压缩。", "error");
            return;
        }

        const transformed = [makeSummaryMessage(state.summary), ...chat.slice(boundary + 1)];
        chat.splice(0, chat.length, ...transformed);
    } catch (error) {
        warn("Interceptor failed:", error);
    }
};

// --------------- 设置面板 ---------------

function syncSettingsUi() {
    const enabled = document.getElementById("ml_enabled");
    if (enabled) enabled.checked = Boolean(settings.enabled);
    const keep = document.getElementById("ml_keep_recent");
    if (keep) keep.value = String(settings.keepRecent);
    const keepValue = document.getElementById("ml_keep_recent_value");
    if (keepValue) keepValue.textContent = String(settings.keepRecent);
    const custom = document.getElementById("ml_custom_prompt");
    if (custom) custom.value = settings.customPrompt || "";
}

function bindUiEvents() {
    document.getElementById("ml_enabled")?.addEventListener("change", function () {
        settings.enabled = Boolean(this.checked);
        saveSettings();
        setStatus(settings.enabled ? "已启用：生成时用摘要替换旧消息。" : "已停用：生成时不会替换消息，摘要仍保留。", "info");
    });

    document.getElementById("ml_keep_recent")?.addEventListener("input", function () {
        settings.keepRecent = Math.max(0, Math.floor(Number(this.value) || 0));
        const label = document.getElementById("ml_keep_recent_value");
        if (label) label.textContent = String(settings.keepRecent);
        saveSettings();
    });

    document.getElementById("ml_custom_prompt")?.addEventListener("input", function () {
        settings.customPrompt = String(this.value || "");
        saveSettings();
    });

    document.getElementById("ml_btn_compress")?.addEventListener("click", onCompressClick);
    document.getElementById("ml_btn_save_summary")?.addEventListener("click", onSaveSummaryClick);
    document.getElementById("ml_btn_clear")?.addEventListener("click", onClearClick);
}

async function mountUi() {
    if (document.getElementById("ml_root")) return;

    const ctx = getContext();
    const html = await ctx.renderExtensionTemplateAsync(getExtensionFolder(), TEMPLATE_NAME, {
        title: "Nenio Memory Lite",
    });

    const host = document.getElementById("extensions_settings2");
    if (!host) throw new Error("找不到扩展设置区域（#extensions_settings2）");

    const wrapper = document.createElement("div");
    wrapper.id = "ml_root";
    wrapper.innerHTML = html;
    host.appendChild(wrapper);

    syncSettingsUi();
    bindUiEvents();
}

function reportFatal(error) {
    warn("Initialization failed:", error);
    const host = document.getElementById("extensions_settings2");
    if (!host) return;
    const box = document.createElement("div");
    box.className = "ml-fatal";
    box.textContent = `Nenio Memory Lite 初始化失败：${error?.message || error}`;
    host.appendChild(box);
}

// --------------- 生命周期 ---------------

function scheduleRefresh() {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
        refreshTimer = null;
        try {
            refreshUi();
        } catch (error) {
            warn("刷新界面失败:", error);
        }
    }, 100);
}

function bindEvents() {
    const ctx = getContext();
    const { eventSource, event_types } = ctx;
    if (!eventSource || !event_types) return;

    for (const type of [
        event_types.CHAT_CHANGED,
        event_types.MESSAGE_SENT,
        event_types.MESSAGE_RECEIVED,
        event_types.MESSAGE_EDITED,
        event_types.MESSAGE_DELETED,
        event_types.MESSAGE_SWIPED,
        event_types.GENERATION_ENDED,
    ]) {
        if (!type) continue;
        eventSource.on(type, () => scheduleRefresh());
    }
}

async function bootstrap() {
    if (initialized) return;
    settings = getSettings();
    try {
        await mountUi();
    } catch (error) {
        reportFatal(error);
    }
    bindEvents();
    refreshUi();
    initialized = true;
    log("Initialized");
}

function registerLifecycle() {
    try {
        const ctx = getContext();
        if (ctx.eventSource && ctx.event_types?.APP_READY) {
            ctx.eventSource.on(ctx.event_types.APP_READY, () => {
                return bootstrap().catch(error => warn("Bootstrap failed:", error));
            });
            return;
        }
    } catch (error) {
        warn("无法注册 APP_READY 监听：", error);
    }

    setTimeout(() => {
        bootstrap().catch(error => warn("Bootstrap failed:", error));
    }, 0);
}

registerLifecycle();
