'use strict';

/**
 * Cross-client interactive button patcher for junexbaileys (`patchMessageBeforeSending`).
 *
 * Fixes three known WhatsApp 2026 client rendering rules that junexbaileys@1.5.0
 * does not handle yet:
 *  1. `nativeFlowMessage.messageVersion = 1` is required for WhatsApp Web to render
 *     interactive buttons instead of a placeholder, and an empty `"{}"`
 *     `messageParamsJson` is stripped.
 *  2. Consumer Android (`CoreMessageStore/addmsg`, AB prop 38770, `DROP_NON_ENTERPRISE`)
 *     silently drops incoming text-only `cta_copy` `interactiveMessage` payloads from
 *     non-enterprise senders, and iPhone hides unwrapped `cta_copy` interactive messages.
 *     Converting text-only `cta_copy` into WhatsApp's native `limited_time_offer` copy
 *     card (on `messageParamsJson`, with `cta_copy` removed from `buttons`) renders and
 *     one-tap copies natively on Consumer Android, Business Android, iPhone, and Mac —
 *     while linked devices (WhatsApp Web / Windows, `device > 0`) receive the clean
 *     unwrapped `cta_copy` interactive message in 1:1 fan-outs.
 *  3. Media-header `cta_copy` interactive messages wrap in `documentWithCaptionMessage`
 *     for primary phones / groups and stay unwrapped for linked devices (WhatsApp Web).
 */

const COPY_NATIVE_FLOW = 'cta_copy';

function isLinkedDeviceJid(jid) {
    if (typeof jid !== 'string') return false;
    const at = jid.indexOf('@');
    const userPart = at >= 0 ? jid.slice(0, at) : jid;
    const colon = userPart.indexOf(':');
    if (colon === -1) return false;
    const device = Number(userPart.slice(colon + 1));
    return Number.isInteger(device) && device > 0;
}

function hasHeaderMedia(header) {
    return Boolean(
        header &&
        (header.imageMessage ||
            header.videoMessage ||
            header.documentMessage ||
            header.locationMessage)
    );
}

function hasCopyButton(interactive) {
    const buttons = interactive?.nativeFlowMessage?.buttons;
    return Array.isArray(buttons) && buttons.some(btn => btn && btn.name === COPY_NATIVE_FLOW);
}

function parseNonEmptyJsonObject(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '{}') return null;
    try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length > 0) {
            return parsed;
        }
    } catch (_) {
        // Non-empty opaque JSON string — preserve caller payload as-is.
        return { __opaque: raw };
    }
    return null;
}

function parseCopyButtonParams(paramsJson) {
    if (typeof paramsJson !== 'string') return null;
    try {
        const parsed = JSON.parse(paramsJson);
        if (!parsed || typeof parsed.copy_code !== 'string' || !parsed.copy_code) return null;
        return {
            displayText: typeof parsed.display_text === 'string' && parsed.display_text.trim()
                ? parsed.display_text.trim()
                : undefined,
            copyCode: parsed.copy_code,
        };
    } catch (_) {
        return null;
    }
}

function plainCopy(obj) {
    if (!obj || typeof obj !== 'object') return obj;
    return { ...obj };
}

/**
 * Ensure `messageVersion: 1` is set on every `nativeFlowMessage` and drop empty
 * `"{}"` `messageParamsJson` that junexbaileys emits by default.
 */
function normalizeNativeFlowMessage(interactive) {
    const flow = interactive?.nativeFlowMessage;
    if (!flow || typeof flow !== 'object') return interactive;

    const currentParams = flow.messageParamsJson;
    const nonEmptyParams = parseNonEmptyJsonObject(currentParams);
    const needsVersion = !flow.messageVersion || flow.messageVersion < 1;
    const needsStripEmptyParams = typeof currentParams === 'string' && !nonEmptyParams;

    if (!needsVersion && !needsStripEmptyParams) return interactive;

    const nextFlow = plainCopy(flow);
    if (needsVersion) nextFlow.messageVersion = 1;
    if (needsStripEmptyParams) delete nextFlow.messageParamsJson;

    return {
        ...plainCopy(interactive),
        nativeFlowMessage: nextFlow,
    };
}

/**
 * Convert a text-only `interactiveMessage` with a single `cta_copy` button into a
 * native `limited_time_offer` copy card (removing `cta_copy` from `buttons` while
 * keeping any sibling buttons such as `cta_url` or `quick_reply`).
 */
function toCopyOfferMessage(interactive) {
    const normalized = normalizeNativeFlowMessage(interactive);
    const flow = normalized?.nativeFlowMessage;
    if (!flow || !Array.isArray(flow.buttons)) return null;
    if (hasHeaderMedia(normalized.header)) return null;
    if (parseNonEmptyJsonObject(flow.messageParamsJson)) return null;

    const copyIndices = [];
    for (let i = 0; i < flow.buttons.length; i += 1) {
        if (flow.buttons[i]?.name === COPY_NATIVE_FLOW) copyIndices.push(i);
    }
    if (copyIndices.length !== 1) return null;

    const copyIdx = copyIndices[0];
    const parsed = parseCopyButtonParams(flow.buttons[copyIdx]?.buttonParamsJson);
    if (!parsed) return null;

    const header = normalized.header;
    const title = (typeof header?.title === 'string' && header.title.trim()) || parsed.displayText || 'Copy code';
    const remainingButtons = flow.buttons.filter((_, idx) => idx !== copyIdx);

    const nextInteractive = plainCopy(normalized);
    if (header && typeof header === 'object') {
        const nextHeader = plainCopy(header);
        delete nextHeader.title;
        nextInteractive.header = nextHeader;
    }
    nextInteractive.nativeFlowMessage = {
        ...plainCopy(flow),
        buttons: remainingButtons,
        messageParamsJson: JSON.stringify({
            limited_time_offer: {
                text: title,
                url: '',
                copy_code: parsed.copyCode,
            },
        }),
        messageVersion: flow.messageVersion && flow.messageVersion >= 1 ? flow.messageVersion : 1,
    };
    return nextInteractive;
}

function wrapInDocumentWithCaption(message) {
    const { messageContextInfo, ...inner } = plainCopy(message);
    return {
        documentWithCaptionMessage: { message: inner },
        ...(messageContextInfo ? { messageContextInfo } : {}),
    };
}

/**
 * Patch one `proto.IMessage` for either a primary phone / group (`isLinkedDevice = false`)
 * or a linked desktop/web client (`isLinkedDevice = true`).
 */
function patchInteractiveForDevice(message, isLinkedDevice) {
    if (!message || typeof message !== 'object') return message;

    if (message.deviceSentMessage?.message) {
        const inner = message.deviceSentMessage.message;
        const patchedInner = patchInteractiveForDevice(inner, isLinkedDevice);
        if (patchedInner === inner) return message;
        return {
            ...plainCopy(message),
            deviceSentMessage: {
                ...plainCopy(message.deviceSentMessage),
                message: patchedInner,
            },
        };
    }

    const interactive = message.interactiveMessage;
    if (!interactive || typeof interactive !== 'object' || !interactive.nativeFlowMessage) {
        return message;
    }

    const normalized = normalizeNativeFlowMessage(interactive);
    const baseMessage = normalized === interactive
        ? message
        : { ...plainCopy(message), interactiveMessage: normalized };

    // Linked devices (WhatsApp Web / Windows) render unwrapped cta_copy natively
    // once messageVersion: 1 is present, and do not render limited_time_offer cards
    // or documentWithCaptionMessage-wrapped native flows.
    if (isLinkedDevice) {
        return baseMessage;
    }

    if (!hasCopyButton(normalized)) {
        return baseMessage;
    }

    const asOffer = toCopyOfferMessage(normalized);
    if (asOffer) {
        return {
            ...plainCopy(baseMessage),
            interactiveMessage: asOffer,
        };
    }

    // Media-header or multi-cta_copy fallback: wrap in documentWithCaptionMessage.
    return wrapInDocumentWithCaption(baseMessage);
}

function needsPerDeviceSplit(message) {
    if (!message || typeof message !== 'object') return false;
    if (message.deviceSentMessage?.message) return needsPerDeviceSplit(message.deviceSentMessage.message);
    return hasCopyButton(message.interactiveMessage);
}

/**
 * Baileys `makeWASocket({ patchMessageBeforeSending })` hook.
 *
 * Returns a single message when all targets need the same payload (groups,
 * newsletters, reporting-token computation with `[jid]`, non-copy messages,
 * or homogeneous devices), and a per-device array only when a 1:1 fan-out
 * mixes primary phones (`device 0`) with linked devices (`device > 0`) on a
 * `cta_copy` interactive message.
 */
function patchMessageBeforeSending(message, recipientJids) {
    if (!message || typeof message !== 'object') return message;

    const phoneMsg = patchInteractiveForDevice(message, false);
    if (!Array.isArray(recipientJids) || recipientJids.length === 0 || !needsPerDeviceSplit(message)) {
        return phoneMsg;
    }

    let hasPhone = false;
    let hasLinked = false;
    for (const rJid of recipientJids) {
        if (isLinkedDeviceJid(rJid)) hasLinked = true;
        else hasPhone = true;
    }

    if (!hasLinked) return phoneMsg;

    const linkedMsg = patchInteractiveForDevice(message, true);
    if (!hasPhone) return linkedMsg;

    return recipientJids.map(recipientJid => ({
        recipientJid,
        message: isLinkedDeviceJid(recipientJid) ? linkedMsg : phoneMsg,
    }));
}

module.exports = {
    patchMessageBeforeSending,
    patchInteractiveForDevice,
    toCopyOfferMessage,
    normalizeNativeFlowMessage,
    isLinkedDeviceJid,
    hasCopyButton,
    hasHeaderMedia,
};
