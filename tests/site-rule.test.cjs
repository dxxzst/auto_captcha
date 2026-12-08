const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');

const source = ['auto-fill.js', 'content.js'].map(name =>
    readFileSync(join(__dirname, '../src/content', name), 'utf8')
).join('\n');

// Run the real content and fill scripts with a local page and a stubbed extension runtime.
function openPage(options = {}) {
    const settings = { autoSolveOnRule: false, autoFill: true, autoSubmit: true, ...options.settings };
    const activity = { highlights: 0, requests: 0, submits: 0 };
    const ready = Promise.withResolvers();
    const completed = Promise.withResolvers();
    let visible = !options.delayed;
    let onMutation, onSettings, onMessage;

    function changeSettings(updates) {
        Object.assign(settings, updates);
        onSettings({ settings: { newValue: { ...settings } } }, 'local');
    }

    const input = {
        value: '', focus() {}, setAttribute() {}, removeAttribute() {},
        dispatchEvent(event) {
            if (event.type === 'input' && this.value) options.onType?.(changeSettings);
        },
        closest: () => ({ dispatchEvent: () => true, submit: () => activity.submits++ })
    };
    const element = { tagName: 'CANVAS', getBoundingClientRect: () => ({ width: 10, height: 10 }) };
    class Detector {
        isVisible() { return visible; }
        highlight() { activity.highlights++; }
        unhighlight() {}
        findRelatedInput() { return input; }
        getDetectedCaptchas() { return this.detectedCaptchas; }
        captureImage() {
            options.onCapture?.(changeSettings);
            return 'x'.repeat(128);
        }
    }

    runInNewContext(source, {
        window: { __CaptchaDetector: Detector }, console, AbortController, Event, KeyboardEvent: Event,
        location: { hostname: 'fixture.invalid' },
        document: {
            documentElement: {}, body: { contains: () => true },
            querySelector: selector => selector === '#fixture' && visible ? element : null
        },
        chrome: {
            storage: { onChanged: { addListener: fn => { onSettings = fn; } } },
            runtime: {
                onMessage: { addListener: fn => { onMessage = fn; } },
                async sendMessage({ action }) {
                    if (action === 'getSettings') return { success: true, settings: { ...settings } };
                    if (action === 'getSiteRule') return { success: true, rule: { selector: '#fixture' } };
                    assert.equal(action, 'recognizeCaptcha');
                    activity.requests++;
                    options.onRequest?.(changeSettings);
                    return { success: true, text: 'abc' };
                }
            }
        },
        MutationObserver: class {
            constructor(callback) { onMutation = callback; }
            observe() { ready.resolve(); }
            disconnect() {}
        },
        setInterval() {}, clearInterval() {},
        setTimeout(callback, ms) {
            if (ms === 1000) setImmediate(() => callback().then(completed.resolve, completed.reject));
            else if (ms !== 2000) setImmediate(callback);
        }
    });
    return {
        activity, input, changeSettings, ready: ready.promise, completed: completed.promise,
        showElement() { visible = true; onMutation(); },
        message(request) { return new Promise(resolve => onMessage(request, {}, resolve)); }
    };
}

test('定位已保存的元素时默认不识别，手动识别仍可用', async () => {
    const page = openPage();
    await page.completed;
    assert.deepEqual(page.activity, { highlights: 1, requests: 0, submits: 0 });
    const selection = await page.message({ action: 'applySiteRule', selector: '#fixture' });
    const result = await page.message({ action: 'recognize', captchaId: selection.captcha.id });
    assert.equal(result.text, 'abc');
    assert.equal(page.activity.requests, 1);
});

test('等待时关闭再打开自动识别，旧任务仅定位', async () => {
    const page = openPage({ delayed: true, settings: { autoSolveOnRule: true } });
    await page.ready;
    page.changeSettings({ autoSolveOnRule: false });
    page.changeSettings({ autoSolveOnRule: true });
    page.showElement();
    await page.completed;
    assert.deepEqual(page.activity, { highlights: 1, requests: 0, submits: 0 });
});

test('抓图期间关闭自动识别，尚未发出的请求被取消', async () => {
    const page = openPage({
        settings: { autoSolveOnRule: true },
        onCapture: change => change({ autoSolveOnRule: false })
    });
    await page.completed;
    assert.equal(page.activity.requests, 0);
    assert.equal(page.input.value, '');
});

for (const setting of ['autoSolveOnRule', 'autoFill']) {
    test(`已发出请求后关闭 ${setting}，不再填充或提交`, async () => {
        const page = openPage({
            settings: { autoSolveOnRule: true },
            onRequest: change => change({ [setting]: false })
        });
        await page.completed;
        assert.equal(page.activity.requests, 1);
        assert.equal(page.input.value, '');
        assert.equal(page.activity.submits, 0);
    });
}

test('填充中关闭自动识别，停止余下输入及提交', async () => {
    const page = openPage({
        settings: { autoSolveOnRule: true },
        onType: change => change({ autoSolveOnRule: false })
    });
    await page.completed;
    assert.equal(page.input.value, 'a');
    assert.equal(page.activity.submits, 0);
});

test('保持开关开启，延迟出现的元素仍按规则处理一次', async () => {
    const page = openPage({ delayed: true, settings: { autoSolveOnRule: true } });
    await page.ready;
    page.showElement();
    await page.completed;
    assert.equal(page.activity.requests, 1);
    assert.equal(page.input.value, 'abc');
    assert.equal(page.activity.submits, 1);
});
