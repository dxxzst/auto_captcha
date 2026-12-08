/**
 * 内容脚本 - 主协调入口
 * 在网页中运行，负责验证码检测、元素选择与自动填充的协调
 */

(function () {
    'use strict';

    // ==================== 日志模块 ====================
    let debugMode = false;

    // 初始化时从 storage 读取 debugMode 设置
    async function initDebugMode() {
        try {
            const response = await chrome.runtime.sendMessage({ action: 'getSettings' });
            if (response.success && response.settings) {
                debugMode = response.settings.debugMode || false;
                // 同时设置全局变量供子模块使用
                window.__captchaDebugMode = debugMode;
            }
        } catch (e) {
            // 忽略错误，保持默认关闭
        }
    }

    // 监听设置变更，动态同步调试模式
    if (chrome.storage && chrome.storage.onChanged) {
        chrome.storage.onChanged.addListener((changes, areaName) => {
            if (areaName === 'local' && changes.settings?.newValue) {
                debugMode = !!changes.settings.newValue.debugMode;
                window.__captchaDebugMode = debugMode;
            }
        });
    }

    const logger = {
        debug: (msg, ...args) => {
            if (debugMode) console.log('[AI Captcha]', msg, ...args);
        },
        info: (msg, ...args) => {
            if (debugMode) console.log('[AI Captcha]', msg, ...args);
        },
        warn: (msg, ...args) => {
            if (debugMode) console.warn('[AI Captcha]', msg, ...args);
        },
        error: (msg, ...args) => {
            // 错误日志始终输出
            console.error('[AI Captcha]', msg, ...args);
        }
    };

    // ==================== 主入口 ====================
    const CaptchaDetector = window.__CaptchaDetector;
    const AutoFill = window.__AutoFill;
    const detector = new CaptchaDetector();
    const autoFill = new AutoFill();
    let currentCaptcha = null;
    let isProcessing = false;
    let ruleAutoSolveToken = 0; // 规则自动识别代次令牌，防止旧流程在新页面/新规则后继续触发识别

    async function init() {
        // 初始化调试模式设置
        await initDebugMode();
        logger.info('内容脚本已加载');
        chrome.runtime.onMessage.addListener(handleMessage);
        
        // 延迟扫描和应用规则（仅当页面存在输入框或匹配到站点规则时执行扫描，避免无关页面回流开销）
        setTimeout(async () => {
            if (document.querySelector('input')) {
                scanPage();
            }
            await checkAndApplySiteRule();
        }, 1000);
    }

    /**
     * 检查并应用网站规则（规则匹配后等待验证码元素出现，再自动识别）
     */
    async function checkAndApplySiteRule() {
        const token = ++ruleAutoSolveToken;
        try {
            // 获取设置
            const settingsResponse = await chrome.runtime.sendMessage({ action: 'getSettings' });
            const settings = settingsResponse.success ? settingsResponse.settings : {};

            // 仅当启用"当匹配到网站规则时自动识别"才需要等待元素并自动识别
            if (!settings.autoSolveOnRule) {
                return;
            }

            // 获取网站规则
            const ruleResponse = await chrome.runtime.sendMessage({
                action: 'getSiteRule',
                hostname: location.hostname
            });

            if (ruleResponse.success && ruleResponse.rule) {
                logger.info('发现网站规则', ruleResponse.rule);

                // 等待规则匹配元素出现（验证码常为异步加载，页面刷新场景必须能等到）
                const element = await waitForRuleElement(ruleResponse.rule.selector);
                if (token !== ruleAutoSolveToken) {
                    return; // 已被新一轮检查取代
                }
                if (!element) {
                    logger.warn('等待验证码元素超时，放弃本轮自动识别');
                    return;
                }

                // 元素就绪后应用规则（handleApplySiteRule 会再次校验可见性）
                await handleApplySiteRule(ruleResponse.rule.selector, async (result) => {
                    if (token !== ruleAutoSolveToken) {
                        return;
                    }
                    if (result.success) {
                        logger.info('自动识别已启用，开始识别...');

                        // 稍微延迟以确保高亮效果可见
                        setTimeout(() => {
                            if (token !== ruleAutoSolveToken) {
                                return;
                            }
                            handleRecognize(result.captcha.id, async (response) => {
                                if (token !== ruleAutoSolveToken) {
                                    return;
                                }
                                if (response && response.success && response.text) {
                                    logger.info('自动识别成功:', response.text);

                                    let freshSettings;
                                    try {
                                        const freshResp = await chrome.runtime.sendMessage({ action: 'getSettings' });
                                        if (!freshResp || !freshResp.success || !freshResp.settings) {
                                            throw new Error('未获取到最新设置');
                                        }
                                        freshSettings = freshResp.settings;
                                    } catch (error) {
                                        logger.error('重读设置失败，跳过自动填充', error);
                                        return;
                                    }

                                    if (token !== ruleAutoSolveToken) {
                                        return;
                                    }

                                    // 自动填充（受"启用自动填充"开关控制）
                                    if (freshSettings.autoFill) {
                                        handleFill(response.text, { autoSubmit: freshSettings.autoSubmit }, (fillResult) => {
                                            if (fillResult && fillResult.success) {
                                                logger.info('自动填充完成');
                                            } else {
                                                logger.error('自动填充失败:', fillResult ? fillResult.error : '未知错误');
                                            }
                                        });
                                    } else {
                                        logger.info('自动填充未启用，跳过填充');
                                    }
                                } else {
                                    logger.error('自动识别失败:', response ? response.error : '未知错误');
                                }
                            });
                        }, 500);
                    }
                });
            }
        } catch (error) {
            logger.error('检查网站规则失败', error);
        }
    }

    /**
     * 等待规则匹配元素出现（轮询 + MutationObserver，总超时 20 秒）
     * 元素存在且可见即返回；超时或页面切换返回 null。
     * @param {string} selector - 规则选择器
     * @returns {Promise<Element|null>}
     */
    async function waitForRuleElement(selector) {
        const timeoutMs = 20000;
        const deadline = Date.now() + timeoutMs;
        let observer = null;
        let interval = null;

        const cleanup = () => {
            observer.disconnect();
            clearInterval(interval);
        };

        const tryFind = () => {
            const element = document.querySelector(selector);
            if (element && detector.isVisible(element)) {
                return element;
            }
            return null;
        };

        // 先做一次立即检查
        const immediate = tryFind();
        if (immediate) {
            return immediate;
        }

        return new Promise((resolve) => {
            let settled = false;
            const finish = (value) => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(value);
            };

            observer = new MutationObserver(() => {
                const element = tryFind();
                if (element) {
                    finish(element);
                }
            });
            observer.observe(document.documentElement, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ['style', 'class', 'hidden']
            });

            interval = setInterval(() => {
                const element = tryFind();
                if (element) {
                    finish(element);
                    return;
                }
                if (Date.now() >= deadline) {
                    finish(null);
                }
            }, 500);
        });
    }

    function handleMessage(message, sender, sendResponse) {
        logger.debug('收到消息:', message.action);

        switch (message.action) {
            case 'scan':
                handleScan(sendResponse);
                return true;
            case 'recognize':
                handleRecognize(message.captchaId, sendResponse);
                return true;
            case 'fill':
                handleFill(message.text, message.options, sendResponse);
                return true;
            case 'getStatus':
                handleGetStatus(sendResponse);
                return true;
            case 'highlight':
                handleHighlight(message.captchaId, sendResponse);
                return true;
            case 'previewCaptcha':
                handlePreviewCaptcha(message.captchaId, sendResponse);
                return true;
            case 'startPicker':
                handleStartPicker(sendResponse);
                return true;
            case 'applySiteRule':
                handleApplySiteRule(message.selector, sendResponse);
                return true;
            default:
                sendResponse({ success: false, error: '未知操作' });
        }
        return false;
    }

    function handleScan(sendResponse) {
        try {
            const captchas = detector.scan();
            const simplifiedCaptchas = captchas.map(c => ({
                id: c.id, type: c.type, confidence: c.confidence,
                rect: c.rect, hasInput: !!c.inputElement
            }));
            currentCaptcha = detector.getMostLikelyCaptcha();
            sendResponse({
                success: true,
                captchas: simplifiedCaptchas,
                bestCaptcha: currentCaptcha ? {
                    id: currentCaptcha.id, type: currentCaptcha.type, confidence: currentCaptcha.confidence
                } : null
            });
        } catch (error) {
            sendResponse({ success: false, error: error.message });
        }
    }

    async function handleRecognize(captchaId, sendResponse) {
        if (isProcessing) {
            sendResponse({ success: false, error: '正在处理中' });
            return;
        }

        isProcessing = true;

        try {
            const captchas = detector.getDetectedCaptchas();
            const captcha = captchaId
                ? captchas.find(c => c.id === captchaId)
                : detector.getMostLikelyCaptcha();

            if (!captcha) throw new Error('未找到验证码');

            // 检查元素是否仍然存在于DOM中
            if (!document.body.contains(captcha.element)) {
                throw new Error('验证码元素已不存在，请重新扫描');
            }

            currentCaptcha = captcha;
            detector.highlight(captcha);

            // 等待一小段时间确保DOM完全渲染
            await new Promise(resolve => setTimeout(resolve, 100));

            logger.info('开始捕获验证码图像...', { type: captcha.type, id: captcha.id });

            // 确保元素可见
            const rect = captcha.element.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) {
                throw new Error('验证码元素不可见');
            }

            const imageData = await detector.captureImage(captcha);

            // 验证图像数据有效性
            if (!imageData || imageData.length < 100) {
                throw new Error('图像数据无效，请重试');
            }

            // 调试输出：显示图像数据信息
            logger.info('图像捕获完成', {
                dataLength: imageData.length,
                prefix: imageData.substring(0, 50) + '...',
                isBase64: imageData.startsWith('data:image')
            });

            // 在控制台输出图像预览（可以在浏览器控制台查看）
            if (debugMode) {
                console.log('%c[AI Captcha] 捕获的验证码图像预览：', 'color: #4CAF50; font-weight: bold');
                console.log('%c ', `
                    background: url(${imageData}) no-repeat;
                    background-size: contain;
                    padding: 50px 100px;
                    border: 2px solid #4CAF50;
                `);
            }

            const response = await chrome.runtime.sendMessage({
                action: 'recognizeCaptcha',
                imageData: imageData
            });

            detector.unhighlight(captcha);

            if (response.success) {
                sendResponse({
                    success: true, text: response.text,
                    elapsed: response.elapsed, captchaId: captcha.id
                });
            } else {
                sendResponse({ success: false, error: response.error });
            }
        } catch (error) {
            logger.error('识别失败', error);
            if (currentCaptcha) {
                detector.unhighlight(currentCaptcha);
            }
            sendResponse({ success: false, error: error.message });
        } finally {
            isProcessing = false;
        }
    }

    async function handleFill(text, options, sendResponse) {
        try {
            if (!currentCaptcha) throw new Error('未检测到验证码');
            if (!currentCaptcha.inputElement) throw new Error('未找到验证码输入框');
            const success = await autoFill.fill(currentCaptcha.inputElement, text, options);
            sendResponse({ success });
        } catch (error) {
            sendResponse({ success: false, error: error.message });
        }
    }

    function handleGetStatus(sendResponse) {
        const captchas = detector.getDetectedCaptchas();
        sendResponse({
            success: true, isProcessing,
            captchaCount: captchas.length, hasCaptcha: captchas.length > 0,
            currentCaptcha: currentCaptcha ? {
                id: currentCaptcha.id, type: currentCaptcha.type, confidence: currentCaptcha.confidence
            } : null
        });
    }

    function handleHighlight(captchaId, sendResponse) {
        const captchas = detector.getDetectedCaptchas();
        const captcha = captchas.find(c => c.id === captchaId);
        if (captcha) {
            detector.highlight(captcha);
            setTimeout(() => detector.unhighlight(captcha), 2000);
            sendResponse({ success: true });
        } else {
            sendResponse({ success: false, error: '未找到验证码' });
        }
    }

    function scanPage() {
        const captchas = detector.scan();
        if (captchas.length > 0) {
            chrome.runtime.sendMessage({
                action: 'captchaDetected',
                count: captchas.length,
                bestConfidence: detector.getMostLikelyCaptcha()?.confidence || 0
            }).catch(() => { });
        }
    }

    // ==================== 调试功能 ====================

    /**
     * 处理验证码预览请求（调试用）
     */
    async function handlePreviewCaptcha(captchaId, sendResponse) {
        try {
            const captchas = detector.getDetectedCaptchas();
            const captcha = captchaId
                ? captchas.find(c => c.id === captchaId)
                : detector.getMostLikelyCaptcha();

            if (!captcha) throw new Error('未找到验证码');

            const imageData = await detector.captureImage(captcha);

            // 在页面上显示预览弹窗
            showCaptchaPreview(imageData, captcha);

            sendResponse({
                success: true,
                imageData: imageData,
                captchaInfo: {
                    id: captcha.id,
                    type: captcha.type,
                    confidence: captcha.confidence
                }
            });
        } catch (error) {
            sendResponse({ success: false, error: error.message });
        }
    }

    /**
     * 在页面上显示验证码预览弹窗
     */
    function showCaptchaPreview(imageData, captchaInfo) {
        // 移除已有的预览
        const existing = document.getElementById('captcha-debug-preview');
        if (existing) existing.remove();

        const overlay = document.createElement('div');
        overlay.id = 'captcha-debug-preview';
        overlay.style.cssText = `
            position: fixed;
            top: 0;
            left: 0;
            right: 0;
            bottom: 0;
            background: rgba(0, 0, 0, 0.8);
            display: flex;
            align-items: center;
            justify-content: center;
            z-index: 999999;
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        `;

        const dialog = document.createElement('div');
        dialog.style.cssText = `
            background: #1a1a2e;
            padding: 24px;
            border-radius: 16px;
            max-width: 500px;
            color: white;
            box-shadow: 0 20px 60px rgba(0,0,0,0.5);
        `;

        dialog.innerHTML = `
            <h3 style="margin: 0 0 16px 0; color: #6366f1;">🔍 验证码捕获调试</h3>
            <div style="margin-bottom: 16px;">
                <p style="margin: 0 0 8px 0; color: #a1a1aa; font-size: 14px;">以下是发送给AI的图像：</p>
                <div style="background: #252540; padding: 16px; border-radius: 8px; text-align: center;">
                    <img id="debug-preview-img" style="max-width: 100%; border: 2px solid #4CAF50; border-radius: 4px;" />
                </div>
            </div>
            <div style="background: #252540; padding: 12px; border-radius: 8px; margin-bottom: 16px; font-size: 13px;">
                <div style="margin-bottom: 6px;"><strong>类型:</strong> <span id="debug-info-type"></span></div>
                <div style="margin-bottom: 6px;"><strong>置信度:</strong> <span id="debug-info-confidence"></span></div>
                <div style="margin-bottom: 6px;"><strong>数据长度:</strong> <span id="debug-info-length"></span></div>
                <div><strong>格式:</strong> <span id="debug-info-format"></span></div>
            </div>
            <div style="display: flex; gap: 12px;">
                <button id="debug-copy-base64" style="
                    flex: 1;
                    padding: 10px;
                    background: #6366f1;
                    color: white;
                    border: none;
                    border-radius: 8px;
                    cursor: pointer;
                    font-size: 14px;
                ">复制Base64</button>
                <button id="debug-download" style="
                    flex: 1;
                    padding: 10px;
                    background: #10b981;
                    color: white;
                    border: none;
                    border-radius: 8px;
                    cursor: pointer;
                    font-size: 14px;
                ">下载图片</button>
                <button id="debug-close" style="
                    flex: 1;
                    padding: 10px;
                    background: #3f3f46;
                    color: white;
                    border: none;
                    border-radius: 8px;
                    cursor: pointer;
                    font-size: 14px;
                ">关闭</button>
            </div>
        `;

        // 使用安全的 DOM 属性赋值，防止 DOM XSS
        const previewImg = dialog.querySelector('#debug-preview-img');
        if (previewImg && typeof imageData === 'string' && imageData.startsWith('data:image/')) {
            previewImg.src = imageData;
        }
        dialog.querySelector('#debug-info-type').textContent = String(captchaInfo.type || '');
        dialog.querySelector('#debug-info-confidence').textContent = `${captchaInfo.confidence}%`;
        dialog.querySelector('#debug-info-length').textContent = `${imageData.length} 字符`;
        dialog.querySelector('#debug-info-format').textContent = `${imageData.substring(5, 30)}...`;

        overlay.appendChild(dialog);
        document.body.appendChild(overlay);

        // 绑定事件
        document.getElementById('debug-copy-base64').onclick = async () => {
            try {
                await navigator.clipboard.writeText(imageData);
                alert('Base64已复制到剪贴板！\n\n您可以将其粘贴到AI对话中测试。');
            } catch (e) {
                // 备用方案
                const textarea = document.createElement('textarea');
                textarea.value = imageData;
                document.body.appendChild(textarea);
                textarea.select();
                document.execCommand('copy');
                textarea.remove();
                alert('Base64已复制！');
            }
        };

        document.getElementById('debug-download').onclick = () => {
            const link = document.createElement('a');
            link.href = imageData;
            link.download = `captcha-debug-${Date.now()}.png`;
            link.click();
        };

        document.getElementById('debug-close').onclick = () => overlay.remove();
        overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
    }

    // ==================== 手动选择功能 ====================

    /**
     * 启动元素选择器
     */
    function handleStartPicker(sendResponse) {
        if (!window.__captchaPicker) {
            sendResponse({ success: false, error: '元素选择器未加载' });
            return false;
        }

        // 启动选择器并立即响应 popup，以便 popup 关闭后用户可直接在页面上点击元素
        window.__captchaPicker.start(async (result) => {
            if (result.cancelled) {
                logger.info('用户取消了元素选择');
            } else if (result.success) {
                // 将选择的元素设置为当前验证码
                const element = result.element;
                const rect = element.getBoundingClientRect();

                currentCaptcha = {
                    type: element.tagName.toLowerCase() === 'img' ? 'image' :
                        element.tagName.toLowerCase() === 'canvas' ? 'canvas' : 'svg',
                    element: element,
                    src: element.src || null,
                    rect: rect,
                    confidence: 100,
                    inputElement: detector.findRelatedInput(element),
                    id: 'manual-selected',
                    selector: result.selector
                };

                detector.detectedCaptchas = [currentCaptcha];

                // 直接保存网站规则到storage（通过Service Worker）
                try {
                    await chrome.runtime.sendMessage({
                        action: 'saveSiteRule',
                        hostname: location.hostname,
                        rule: {
                            selector: result.selector,
                            info: result.info
                        }
                    });
                    logger.info('网站规则已保存', { hostname: location.hostname, selector: result.selector });

                    // 显示成功提示
                    showSaveSuccessToast(result.selector);
                } catch (error) {
                    logger.error('保存规则失败', error);
                }
            }
        });

        sendResponse({ success: true, started: true });
        return false;
    }

    /**
     * 显示保存成功的提示
     */
    function showSaveSuccessToast(selector) {
        // 移除已有的提示
        const existing = document.getElementById('captcha-save-toast');
        if (existing) existing.remove();

        const toast = document.createElement('div');
        toast.id = 'captcha-save-toast';
        toast.style.cssText = `
            position: fixed;
            top: 20px;
            left: 50%;
            transform: translateX(-50%);
            background: linear-gradient(135deg, #10b981, #059669);
            color: white;
            padding: 14px 24px;
            border-radius: 12px;
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
            font-size: 14px;
            z-index: 999999;
            box-shadow: 0 4px 20px rgba(0, 0, 0, 0.3);
            display: flex;
            align-items: center;
            gap: 10px;
            animation: slideDown 0.3s ease;
        `;

        toast.innerHTML = `
            <span style="font-size: 18px;">✅</span>
            <span>验证码规则已保存！下次访问将自动识别</span>
        `;

        // 添加动画样式
        const style = document.createElement('style');
        style.textContent = `
            @keyframes slideDown {
                from { opacity: 0; transform: translateX(-50%) translateY(-20px); }
                to { opacity: 1; transform: translateX(-50%) translateY(0); }
            }
        `;
        document.head.appendChild(style);

        document.body.appendChild(toast);

        // 3秒后自动消失
        setTimeout(() => {
            toast.style.transition = 'opacity 0.3s ease';
            toast.style.opacity = '0';
            setTimeout(() => toast.remove(), 300);
        }, 3000);
    }

    /**
     * 应用网站规则选择元素
     */
    async function handleApplySiteRule(selector, sendResponse) {
        try {
            const element = document.querySelector(selector);

            if (!element) {
                sendResponse({ success: false, error: '未找到匹配元素' });
                return;
            }

            // 如果是图片元素，等待加载完成
            if (element.tagName === 'IMG') {
                await waitForElementLoad(element);
            }

            const rect = element.getBoundingClientRect();

            // 确保元素可见
            if (rect.width === 0 || rect.height === 0) {
                sendResponse({ success: false, error: '元素不可见' });
                return;
            }

            currentCaptcha = {
                type: element.tagName.toLowerCase() === 'img' ? 'image' :
                    element.tagName.toLowerCase() === 'canvas' ? 'canvas' : 'svg',
                element: element,
                src: element.src || null,
                rect: rect,
                confidence: 100,
                inputElement: detector.findRelatedInput(element),
                id: 'rule-selected',
                selector: selector
            };

            detector.detectedCaptchas = [currentCaptcha];
            detector.highlight(currentCaptcha);

            setTimeout(() => detector.unhighlight(currentCaptcha), 2000);

            sendResponse({
                success: true,
                captcha: {
                    id: currentCaptcha.id,
                    type: currentCaptcha.type,
                    confidence: 100
                }
            });
        } catch (error) {
            logger.error('应用规则失败', error);
            sendResponse({ success: false, error: error.message });
        }
    }

    /**
     * 等待元素加载完成（复用 CaptchaDetector.waitForImageLoad）
     */
    async function waitForElementLoad(element) {
        if (element.tagName === 'IMG') {
            await detector.waitForImageLoad(element);
        }
    }

    init();
})();

