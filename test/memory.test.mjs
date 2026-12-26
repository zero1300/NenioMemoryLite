// ============================================================
// Nenio Memory Lite 回归测试（零依赖）
// 运行：node test/memory.test.mjs
//
// 用极简 DOM 桩加载扩展，通过真实的按钮点击与事件驱动，
// 只断言可观测行为：弹窗里预览的文本、实际发送的 prompt、
// chatMetadata 里的状态、拦截器输出给模型的上下文。
// ============================================================

import { copyFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const sourcePath = fileURLToPath(new URL("../index.js", import.meta.url));
const templateHtml = readFileSync(new URL("../settings.html", import.meta.url), "utf8");
const sharedTmpDir = mkdtempSync(join(tmpdir(), "ml-test-"));
let moduleSequence = 0;

// --------------- 运行环境桩 ---------------

/** 极简 DOM 桩：支持 innerHTML 里的 id 注册、事件分发、appendChild/remove */
function makeDocumentStub() {
    const byId = new Map();

    function registerFromHtml(html) {
        for (const match of String(html).matchAll(/id="([^"]+)"/g)) {
            if (!byId.has(match[1])) byId.set(match[1], makeElement(match[1]));
        }
    }

    function makeElement(id = "") {
        const handlers = new Map();
        const element = {
            id,
            tagName: "DIV",
            textContent: "",
            value: "",
            checked: false,
            disabled: false,
            className: "",
            children: [],
            _innerHTML: "",
            get innerHTML() {
                return element._innerHTML;
            },
            set innerHTML(html) {
                element._innerHTML = String(html);
                registerFromHtml(element._innerHTML);
            },
            addEventListener(type, handler) {
                if (!handlers.has(type)) handlers.set(type, []);
                handlers.get(type).push(handler);
            },
            removeEventListener(type, handler) {
                const list = handlers.get(type) || [];
                const index = list.indexOf(handler);
                if (index >= 0) list.splice(index, 1);
            },
            async dispatch(type) {
                for (const handler of [...(handlers.get(type) || [])]) {
                    await handler.call(element, { type, target: element });
                }
            },
            async click() {
                await element.dispatch("click");
            },
            appendChild(child) {
                element.children.push(child);
                if (child.id) byId.set(child.id, child);
                return child;
            },
            remove() {
                if (element.id) byId.delete(element.id);
                for (const match of element._innerHTML.matchAll(/id="([^"]+)"/g)) {
                    byId.delete(match[1]);
                }
                const index = document.body.children.indexOf(element);
                if (index >= 0) document.body.children.splice(index, 1);
            },
        };
        return element;
    }

    const body = makeElement("body");
    byId.set("extensions_settings2", makeElement("extensions_settings2"));

    const document = {
        body,
        activeElement: null,
        createElement: () => makeElement(""),
        getElementById: id => byId.get(id) || null,
    };
    return document;
}

/** 造一条可压缩消息，send_date 唯一 */
function makeMessage(index, body = `第 ${index} 条消息的正文`) {
    return {
        name: index % 2 === 0 ? "User" : "Char",
        is_user: index % 2 === 0,
        is_system: false,
        mes: body,
        send_date: `2026-01-01 10:${String(index).padStart(2, "0")}`,
    };
}

/** 造一段聊天记录 */
function makeChat(count) {
    return Array.from({ length: count }, (_, index) => makeMessage(index));
}

/** 模拟 SillyTavern 的 Generate：拦截器拿到的是过滤后的新数组 */
function makeCoreChat(chat) {
    return chat.filter(message => !message.is_system).map(message => ({ ...message }));
}

/** 加载扩展实例（每个场景重建一次模块，避免模块级状态互相污染） */
async function createHarness(chat, chatMetadata = {}, options = {}) {
    const handlers = new Map();
    const eventSource = {
        on(type, handler) {
            if (!handlers.has(type)) handlers.set(type, []);
            handlers.get(type).push(handler);
            return eventSource;
        },
    };
    const eventTypes = {
        APP_READY: "app_ready",
        CHAT_CHANGED: "chat_changed",
        MESSAGE_SENT: "message_sent",
        MESSAGE_RECEIVED: "message_received",
        MESSAGE_EDITED: "message_edited",
        MESSAGE_DELETED: "message_deleted",
        MESSAGE_SWIPED: "message_swiped",
        GENERATION_ENDED: "generation_ended",
    };

    const rawCalls = [];
    let saveCount = 0;
    const ctx = {
        chat,
        chatMetadata,
        extensionSettings: {},
        eventSource,
        event_types: eventTypes,
        name1: "User",
        name2: "Char",
        generateRaw: async request => {
            rawCalls.push(request);
            if (options.generate) return await options.generate(request, ctx);
            return "测试用摘要";
        },
        saveMetadata: async () => {
            saveCount += 1;
        },
        saveSettingsDebounced: () => {},
        renderExtensionTemplateAsync: async () => templateHtml,
        chat_metadata: chatMetadata,
    };

    globalThis.SillyTavern = { getContext: () => ctx };
    globalThis.window = {};
    globalThis.document = makeDocumentStub();

    const target = join(sharedTmpDir, `ext-${moduleSequence++}.mjs`);
    copyFileSync(sourcePath, target);
    await import(pathToFileURL(target).href);

    const emit = async type => {
        for (const handler of handlers.get(type) || []) {
            await handler();
        }
    };

    await emit(eventTypes.APP_READY);

    const $ = id => globalThis.document.getElementById(id);
    const click = id => $(id).click();
    const intercept = async (type = "normal") => {
        const coreChat = makeCoreChat(ctx.chat);
        await globalThis.memoryLiteInterceptor(coreChat, 4096, () => {}, type);
        return coreChat;
    };

    return { ctx, emit, $, click, intercept, rawCalls, saves: () => saveCount };
}

function stateOf(ctx) {
    return ctx.chatMetadata.memory_lite;
}

// --------------- 用例 ---------------

const results = [];

async function test(name, body) {
    try {
        await body();
        results.push({ name, ok: true });
        console.log(`  PASS  ${name}`);
    } catch (error) {
        results.push({ name, ok: false, error });
        console.log(`  FAIL  ${name}`);
        console.log(`        ${error.message}`);
    }
}

console.log("\nNenio Memory Lite 回归测试\n");

await test("初始化后默认设置生效，统计显示全部未压缩", async () => {
    const { ctx, $ } = await createHarness(makeChat(10));
    assert.equal(ctx.extensionSettings.memory_lite.enabled, true);
    assert.equal(ctx.extensionSettings.memory_lite.keepRecent, 6);
    assert.equal($("ml_enabled").checked, true);
    assert.equal($("ml_keep_recent").value, "6");
    assert.equal($("ml_stat_covered").textContent, "0");
    assert.equal($("ml_stat_pending").textContent, "10");
});

await test("点“压缩旧消息…”只弹预览，不调用模型", async () => {
    const { $, click, rawCalls } = await createHarness(makeChat(10));
    await click("ml_btn_compress");

    assert.equal(rawCalls.length, 0);
    assert.ok($("ml_modal"), "应该弹出预览");
    const preview = $("ml_modal_preview").textContent;
    assert.ok(preview.includes("【新增对话】"));
    assert.ok(preview.includes("第 3 条消息的正文"), "第 4 条（下标 3）应被纳入");
    assert.ok(!preview.includes("第 4 条消息的正文"), "最近 6 条应保留原文");
    assert.ok($("ml_modal_title").textContent.includes("本次压缩 4 条消息"), "标题应写明压缩条数");
});

await test("预览点取消：不发送请求、不写状态", async () => {
    const { ctx, $, click, rawCalls } = await createHarness(makeChat(10));
    await click("ml_btn_compress");
    await click("ml_modal_cancel");

    assert.equal(rawCalls.length, 0);
    assert.equal($("ml_modal"), null, "弹窗应关闭");
    assert.equal(stateOf(ctx).summary, "");
    assert.equal(stateOf(ctx).through, null);
});

await test("确认发送：发出的 prompt 与预览完全一致，摘要与边界写入状态", async () => {
    const { ctx, $, click, rawCalls, saves } = await createHarness(makeChat(10));
    await click("ml_btn_compress");
    const previewText = $("ml_modal_preview").textContent;

    await click("ml_modal_confirm");

    assert.equal(rawCalls.length, 1);
    assert.equal(rawCalls[0].prompt, previewText, "实际发送内容必须和用户看到的一致");
    assert.equal(rawCalls[0].responseLength, 1200);
    assert.equal(stateOf(ctx).summary, "测试用摘要");
    assert.equal(stateOf(ctx).through.index, 3, "边界应是最后一条被压缩的消息（下标 3）");
    assert.ok(saves() >= 1, "应保存 chatMetadata");
    assert.equal($("ml_modal"), null, "确认后弹窗应关闭");
});

await test("生成前拦截器把边界及之前替换成一条 system 摘要，原文保留、真实聊天不被改", async () => {
    const { ctx, click, intercept } = await createHarness(makeChat(10));
    await click("ml_btn_compress");
    await click("ml_modal_confirm");

    const coreChat = await intercept();

    assert.equal(coreChat.length, 7, "1 条摘要 + 6 条保留原文");
    assert.equal(coreChat[0].extra.type, "narrator");
    assert.equal(coreChat[0].is_user, false);
    assert.equal(coreChat[0].is_system, false);
    assert.ok(coreChat[0].mes.startsWith("【对话摘要】"));
    assert.ok(coreChat[0].mes.includes("测试用摘要"));
    assert.equal(coreChat[1].mes, "第 4 条消息的正文");
    assert.equal(coreChat[6].mes, "第 9 条消息的正文");

    assert.equal(ctx.chat.length, 10, "真实聊天不能被修改");
    assert.equal(ctx.chat[0].mes, "第 0 条消息的正文");
});

await test("删掉边界之前的消息后，仍按指纹定位，不吞掉未压缩消息", async () => {
    const { ctx, click, intercept } = await createHarness(makeChat(10));
    await click("ml_btn_compress");
    await click("ml_modal_confirm");

    ctx.chat.splice(1, 1);

    const coreChat = await intercept();

    assert.equal(coreChat.length, 7);
    assert.ok(coreChat[0].mes.includes("测试用摘要"));
    assert.deepEqual(
        coreChat.slice(1).map(message => message.mes),
        ["第 4 条消息的正文", "第 5 条消息的正文", "第 6 条消息的正文", "第 7 条消息的正文", "第 8 条消息的正文", "第 9 条消息的正文"],
    );
});

await test("边界消息被删：清空摘要、本次不替换、给出提示", async () => {
    const { ctx, $, click, intercept } = await createHarness(makeChat(10));
    await click("ml_btn_compress");
    await click("ml_modal_confirm");

    ctx.chat.splice(3, 1);

    const coreChat = await intercept();

    assert.equal(coreChat.length, 9, "摘要失效后应原样发送全部消息");
    assert.equal(coreChat[0].mes, "第 0 条消息的正文");
    assert.equal(stateOf(ctx).summary, "");
    assert.equal(stateOf(ctx).through, null);
    assert.ok($("ml_status").textContent.includes("边界"));
});

await test("边界消息被编辑过：靠“发送时间 + 发送者”兜底，摘要继续生效", async () => {
    const { ctx, click, intercept } = await createHarness(makeChat(10));
    await click("ml_btn_compress");
    await click("ml_modal_confirm");

    ctx.chat[3].mes = "被编辑过的第 3 条消息";

    const coreChat = await intercept();

    assert.equal(coreChat.length, 7);
    assert.ok(coreChat[0].mes.includes("测试用摘要"));
    assert.equal(coreChat[1].mes, "第 4 条消息的正文");
});

await test("超长对话按预算只取最早一段，剩下的留到下次", async () => {
    // 40 条，保留最近 6 条 → 34 条候选；每条 1200 字 + 24 开销，32000 字预算放得下 26 条
    const chat = Array.from({ length: 40 }, (_, index) =>
        makeMessage(index, `#${index} ` + "长".repeat(3000)));
    const { ctx, $, click, rawCalls } = await createHarness(chat);

    await click("ml_btn_compress");

    const preview = $("ml_modal_preview").textContent;
    assert.ok($("ml_modal_title").textContent.includes("本次压缩 26 条消息"), "每条 1200 字上限时，32000 字预算只放得下 26 条");
    assert.ok(preview.includes("#0 ") && preview.includes("#25 "));
    assert.ok(!preview.includes("#26 "), "第 27 条应留到下次");
    assert.ok(preview.includes("已省略"), "超长单条消息应标注截断");

    await click("ml_modal_confirm");
    assert.equal(rawCalls.length, 1);
    assert.equal(stateOf(ctx).through.index, 25);
});

await test("未压缩消息不超过保留条数时，提示没有可压缩的消息且不弹窗", async () => {
    const { $, click, rawCalls } = await createHarness(makeChat(6));
    await click("ml_btn_compress");

    assert.equal($("ml_modal"), null);
    assert.equal(rawCalls.length, 0);
    assert.ok($("ml_status").textContent.includes("没有可压缩的消息"));
});

await test("手动编辑摘要可保存并生效；清空后拦截器不再替换", async () => {
    const { ctx, $, click, intercept } = await createHarness(makeChat(10));
    await click("ml_btn_compress");
    await click("ml_modal_confirm");

    $("ml_summary").value = "手改摘要";
    await click("ml_btn_save_summary");
    assert.equal(stateOf(ctx).summary, "手改摘要");

    let coreChat = await intercept();
    assert.ok(coreChat[0].mes.includes("手改摘要"));

    await click("ml_btn_clear");
    assert.equal(stateOf(ctx).summary, "");
    assert.equal(stateOf(ctx).through, null);

    coreChat = await intercept();
    assert.equal(coreChat.length, 10);
    assert.equal(coreChat[0].mes, "第 0 条消息的正文");
});

await test("摘要生成期间切换聊天：结果丢弃，不写进任何聊天", async () => {
    let release;
    const gate = new Promise(resolve => {
        release = resolve;
    });
    const oldMeta = {};
    const harness = await createHarness(makeChat(10), oldMeta, {
        generate: async () => {
            await gate;
            return "切换后才返回的摘要";
        },
    });
    const { ctx, $, click } = harness;

    await click("ml_btn_compress");
    const pending = click("ml_modal_confirm");

    const otherMeta = {};
    ctx.chat = makeChat(3);
    ctx.chatMetadata = otherMeta;
    ctx.chat_metadata = otherMeta;

    release();
    await pending;

    assert.equal(oldMeta.memory_lite.summary, "", "旧聊天不应写入结果");
    assert.equal(oldMeta.memory_lite.through, null);
    assert.equal(otherMeta.memory_lite, undefined, "新聊天不应被写入");
    assert.ok($("ml_status").textContent.includes("聊天已切换"));
});

await test("自定义提示词会替换默认要求，并原样出现在预览与请求里", async () => {
    const { $, click, rawCalls } = await createHarness(makeChat(10));
    const custom = "自定义要求：只记人名和地点。";

    const box = $("ml_custom_prompt");
    box.value = custom;
    await box.dispatch("input");

    await click("ml_btn_compress");
    const preview = $("ml_modal_preview").textContent;
    assert.ok(preview.startsWith(custom));
    assert.ok(!preview.includes("角色扮演对话维护长期记忆"), "默认要求应被替换");

    await click("ml_modal_confirm");
    assert.equal(rawCalls[0].prompt, preview);
    assert.ok(rawCalls[0].prompt.startsWith(custom));
});

await test("quiet 生成和真实聊天数组都不会被替换", async () => {
    const { ctx, click, intercept } = await createHarness(makeChat(10));
    await click("ml_btn_compress");
    await click("ml_modal_confirm");

    const quietChat = await intercept("quiet");
    assert.equal(quietChat.length, 10);

    await globalThis.memoryLiteInterceptor(ctx.chat, 4096, () => {}, "normal");
    assert.equal(ctx.chat.length, 10);
    assert.equal(ctx.chat[0].mes, "第 0 条消息的正文");
});

const HTML_MESSAGE = `> [!NOTE]
> **我** > <div align="right">
> <table style="border:none; background-color:transparent;">
> <tr>
> <td style="background-color: #ffffff; color: #000; border-radius: 6px; padding: 8px 12px; max-width: 80%; line-height: 1.4; border: 1px solid #e7e7e7; font-size: 14px;">
> 沈悦，你进去都有小十分钟了。
> </td>
> <td style="vertical-align: top; width: 40px;">
> <img src="https://cdn.pixabay.com/photo/2015/10/05/22/37/blank-profile-picture-973460_1280.png" width="35" height="35" style="border-radius: 4px; margin-left: 8px;">
> </td>
> </tr>
> </table>
> </div>`;

await test("带 HTML 模板的消息在总结 prompt 里被压成纯文本，原始消息与指纹不变", async () => {
    const chat = makeChat(10);
    chat[3].mes = HTML_MESSAGE;
    chat[4].mes = HTML_MESSAGE;
    const { ctx, $, click, intercept } = await createHarness(chat);

    await click("ml_btn_compress");
    const preview = $("ml_modal_preview").textContent;

    assert.ok(preview.includes("沈悦，你进去都有小十分钟了。"), "真实对话应保留");
    assert.ok(!preview.includes("<div"), "不应把 HTML 标签送进 prompt");
    assert.ok(!preview.includes("background-color"), "不应把内联样式送进 prompt");
    assert.ok(!preview.includes("cdn.pixabay.com"), "装饰性图片地址应丢弃");
    assert.ok(!preview.includes("**"), "markdown 强调符号应去掉");

    await click("ml_modal_confirm");
    assert.equal(ctx.chat[3].mes, HTML_MESSAGE, "原始消息不能被改");

    const coreChat = await intercept();
    assert.equal(coreChat.length, 7, "边界仍按原始消息指纹定位");
    assert.equal(coreChat[1].mes, HTML_MESSAGE, "保留原文的消息保持原样发送");
});

await test("预算按纯文本长度计算：HTML 很长但文字很短的消息不会被白占额度", async () => {
    const chat = Array.from({ length: 20 }, (_, index) => makeMessage(
        index,
        `<div style="${"x".repeat(5000)}">消息${index}的文字</div>`,
    ));
    const { $, click } = await createHarness(chat);

    await click("ml_btn_compress");
    assert.ok($("ml_modal_title").textContent.includes("本次压缩 14 条消息"),
        "去掉 HTML 后每条只占几个字，14 条可压缩消息应一次全部放入预算");
    const preview = $("ml_modal_preview").textContent;
    assert.ok(preview.includes("消息0的文字") && preview.includes("消息13的文字"));
    assert.ok(!preview.includes("xxxx"));
});

await test("模型返回带 HTML 标记的摘要会被清洗后再保存", async () => {
    const { ctx, click } = await createHarness(makeChat(10), {}, {
        generate: async () => `<div style="color:red"><b>摘要正文</b></div>\n**重要**`,
    });
    await click("ml_btn_compress");
    await click("ml_modal_confirm");

    assert.equal(stateOf(ctx).summary, "摘要正文\n\n重要");
});

// --------------- 汇总 ---------------

const failed = results.filter(result => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过\n`);
if (failed.length) {
    process.exitCode = 1;
}
