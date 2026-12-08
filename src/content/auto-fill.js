/**
 * 自动填充模块
 * 将识别结果填入验证码输入框
 */

(function () {
    'use strict';

    const logger = {
        debug: (msg, ...args) => {
            if (window.__captchaDebugMode) console.log('[AI Captcha]', msg, ...args);
        },
        info: (msg, ...args) => {
            if (window.__captchaDebugMode) console.log('[AI Captcha]', msg, ...args);
        },
        warn: (msg, ...args) => {
            if (window.__captchaDebugMode) console.warn('[AI Captcha]', msg, ...args);
        },
        error: (msg, ...args) => {
            console.error('[AI Captcha]', msg, ...args);
        }
    };

/**
 * 自动填充类
 */
class AutoFill {
    constructor() {
        this.lastFilledInput = null;
    }

    /**
     * 填充验证码
     * @param {HTMLInputElement} inputElement - 输入框元素
     * @param {string} text - 要填充的文本
     * @param {object} options - 选项
     * @returns {Promise<boolean>} - 是否成功
     */
    async fill(inputElement, text, options = {}) {
        const {
            simulate = true,  // 是否模拟用户输入
            autoSubmit = false, // 是否自动提交
            signal
        } = options;

        try {
            logger.info('开始填充验证码', { text, simulate });

            if (!inputElement) {
                throw new Error('未找到输入框');
            }

            if (signal?.aborted) return false;
            // 聚焦输入框
            inputElement.focus();

            // 清空现有内容
            inputElement.value = '';
            this.dispatchEvent(inputElement, 'input');

            if (simulate) {
                // 模拟逐字输入
                await this.simulateTyping(inputElement, text, signal);
                if (signal?.aborted) return false;
            } else {
                // 直接设置值
                inputElement.value = text;
                this.dispatchEvent(inputElement, 'input');
                this.dispatchEvent(inputElement, 'change');
            }

            this.lastFilledInput = inputElement;

            // 高亮输入框表示填充完成
            this.highlightInput(inputElement);

            logger.info('验证码填充完成');

            // 自动提交
            if (autoSubmit) {
                await this.submitForm(inputElement);
            }

            return true;
        } catch (error) {
            logger.error('填充失败', error);
            return false;
        }
    }

    /**
     * 模拟用户逐字输入
     * @param {HTMLInputElement} input - 输入框
     * @param {string} text - 文本
     */
    async simulateTyping(input, text, signal) {
        for (const char of text) {
            if (signal?.aborted) return;
            // 触发keydown
            this.dispatchKeyEvent(input, 'keydown', char);

            // 添加字符
            input.value += char;

            // 触发input事件
            this.dispatchEvent(input, 'input');

            // 触发keyup
            this.dispatchKeyEvent(input, 'keyup', char);

            // 随机延迟模拟真实输入
            await this.delay(50 + Math.random() * 100);
        }

        if (signal?.aborted) return;
        // 触发change事件
        this.dispatchEvent(input, 'change');

        // 触发blur事件
        this.dispatchEvent(input, 'blur');
    }

    /**
     * 派发事件
     * @param {Element} element - 元素
     * @param {string} eventType - 事件类型
     */
    dispatchEvent(element, eventType) {
        const event = new Event(eventType, {
            bubbles: true,
            cancelable: true
        });
        element.dispatchEvent(event);
    }

    /**
     * 派发键盘事件
     * @param {Element} element - 元素
     * @param {string} eventType - 事件类型
     * @param {string} key - 按键
     */
    dispatchKeyEvent(element, eventType, key) {
        let code = key;
        let keyCode = key.charCodeAt(0);

        if (key === 'Enter') {
            code = 'Enter';
            keyCode = 13;
        } else if (/^[a-zA-Z]$/.test(key)) {
            code = `Key${key.toUpperCase()}`;
            keyCode = key.toUpperCase().charCodeAt(0);
        } else if (/^[0-9]$/.test(key)) {
            code = `Digit${key}`;
            keyCode = key.charCodeAt(0);
        }

        const event = new KeyboardEvent(eventType, {
            key: key,
            code: code,
            charCode: keyCode,
            keyCode: keyCode,
            bubbles: true,
            cancelable: true
        });
        element.dispatchEvent(event);
    }

    /**
     * 延迟
     * @param {number} ms - 毫秒
     */
    delay(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    /**
     * 高亮输入框
     * @param {HTMLInputElement} input - 输入框
     */
    highlightInput(input) {
        input.setAttribute('data-captcha-filled', 'true');

        // 2秒后恢复
        setTimeout(() => {
            input.removeAttribute('data-captcha-filled');
        }, 2000);
    }

    /**
     * 提交表单
     * @param {HTMLInputElement} input - 输入框
     */
    async submitForm(input) {
        logger.info('尝试提交表单');

        // 查找表单
        const form = input.closest('form');

        if (form) {
            // 触发submit事件
            const submitEvent = new Event('submit', {
                bubbles: true,
                cancelable: true
            });

            const prevented = !form.dispatchEvent(submitEvent);

            if (!prevented) {
                form.submit();
            }
        } else {
            // 尝试查找提交按钮
            logger.info('未找到表单，尝试查找提交按钮...');
            const parent = input.parentElement?.parentElement?.parentElement || document;
            const submitBtn = parent.querySelector(
                'button[type="submit"], input[type="submit"], button:not([type])'
            );

            if (submitBtn) {
                logger.info('点击提交按钮');
                submitBtn.click();
            } else {
                // 模拟按回车键
                logger.info('模拟回车键提交');
                this.dispatchKeyEvent(input, 'keydown', 'Enter');
                this.dispatchKeyEvent(input, 'keypress', 'Enter');
                this.dispatchKeyEvent(input, 'keyup', 'Enter');
            }
        }
    }

    /**
     * 获取最后填充的输入框
     * @returns {HTMLInputElement|null}
     */
    getLastFilledInput() {
        return this.lastFilledInput;
    }
}

    window.__AutoFill = AutoFill;
})();
