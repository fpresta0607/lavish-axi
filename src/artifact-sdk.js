/* global CSS, Element, MutationObserver, ResizeObserver, document, getComputedStyle, parent, window */

import { readArtifactRevisions } from "./artifact-revisions.js";
import { watchBoardTips } from "./board-tips.js";
import { createVoiceBubble, dictationKey, insertDictation, messageBoxHtml, voiceStatus } from "./message-box.js";
import { pageDefaultsCss, pageSetsItsOwnColors } from "./page-colors.js";
import * as mermaidHelpers from "./mermaid-node.js";
import { choiceAnswer, marksEveryOption, movedChoiceIndex, orderedChoices, parsePageChoices } from "./page-choices.js";
import { tableCellTarget } from "./table-cell.js";

export const LAVISH_INTERNAL_QUEUE_KEY = "_lavishQueueKey";

export const MODE_TOGGLE_HOTKEY_KEY = "i";

export function isModeToggleHotkeyEvent(event) {
  if (event.shiftKey || event.altKey) return false;
  return Boolean(event.metaKey || event.ctrlKey) && String(event.key || "").toLowerCase() === MODE_TOGGLE_HOTKEY_KEY;
}

// Derive the browser-only replacement key used to collapse unsent updates for the same input.
// The key is stripped by the chrome before prompts are sent to the server or returned by poll.
export function deriveLavishQueueKey(element, options = {}) {
  function stringValue(value) {
    return value === null || value === undefined ? "" : String(value);
  }

  function attributeValue(el, name) {
    if (!el) return "";
    if (el.getAttribute) {
      const value = el.getAttribute(name);
      if (value !== null && value !== undefined) return value;
    }
    return el[name] || "";
  }

  function tagName(el) {
    return stringValue(el?.tagName || el?.nodeName).toLowerCase();
  }

  function closestElementMatching(el, selector) {
    return el && el.closest ? el.closest(selector) : null;
  }

  function elementPath(el) {
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && parts.length < 6) {
      let part = tagName(node) || "element";
      const id = stringValue(attributeValue(node, "id") || node.id).trim();
      if (id) {
        part += `#${id}`;
        parts.unshift(part);
        break;
      }

      const parent = node.parentElement;
      if (parent && parent.children) {
        const siblings = [...parent.children].filter((child) => tagName(child) === tagName(node));
        if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      node = parent;
    }
    return parts.join(" > ");
  }

  function scopeKey(el) {
    const scope = closestElementMatching(el, "form,fieldset") || el?.parentElement || el;
    const tag = tagName(scope) || "scope";
    const explicit = stringValue(
      attributeValue(scope, "data-lavish-question") || attributeValue(scope, "id") || attributeValue(scope, "name"),
    ).trim();
    if (explicit) return `${tag}:${explicit}`;
    return elementPath(scope) || tag;
  }

  function controlIdentity(el) {
    const identity = stringValue(attributeValue(el, "name") || attributeValue(el, "id") || el?.name).trim();
    if (identity) return identity;
    return elementPath(el);
  }

  function isKeyedInputType(type) {
    return !new Set(["button", "submit", "reset", "file", "image", "hidden", "radio", "checkbox"]).has(type);
  }

  if (Object.hasOwn(options, "queueKey")) {
    return stringValue(options.queueKey).trim();
  }

  const question = closestElementMatching(element, "[data-lavish-question]");
  const questionKey = stringValue(attributeValue(question, "data-lavish-question")).trim();
  if (questionKey) return `question:${questionKey}`;

  const tag = tagName(element);
  const type = stringValue(attributeValue(element, "type") || element?.type).toLowerCase();
  const scope = scopeKey(element);

  if (tag === "input" && type === "radio") {
    const name = stringValue(attributeValue(element, "name") || element?.name).trim();
    if (name) return `radio:${scope}:${name}`;
    return "";
  }

  if (tag === "input" && type === "checkbox") {
    const identity = controlIdentity(element);
    const explicitValue = stringValue(element?.getAttribute ? element.getAttribute("value") : "").trim();
    const option = explicitValue || stringValue(attributeValue(element, "id") || elementPath(element)).trim();
    if (identity) return `checkbox:${scope}:${identity}:${option}`;
    return "";
  }

  if (tag === "select" || tag === "textarea" || (tag === "input" && isKeyedInputType(type))) {
    const identity = controlIdentity(element);
    if (identity) return `field:${scope}:${identity}`;
  }

  return "";
}

export function isNativeInteractiveControl(el) {
  return !!(
    el &&
    el.closest &&
    el.closest(
      "button,input,select,textarea,option,optgroup,label,summary,[contenteditable]:not([contenteditable='false'])",
    )
  );
}

// A severe text failure needs rendered-fragment proof. Scroll dimensions include harmless font
// ink, masks, transforms, and offscreen carousel content, so they are never sufficient. A line is
// severe only when a material portion of a real text fragment crosses its own clipping boundary,
// or a wrapped line spills substantially outside its own visible box. Explicit truncation and
// standard accessibility hiding are author intent and stay silent.
export function classifySevereTextOverflow({
  fragments,
  box,
  overflowX,
  overflowY,
  isTruncated = false,
  isVisuallyHidden = false,
  minOutsideRatio = 0.2,
  epsilon = 1,
}) {
  function overflowOf(fragment, boundary, axis) {
    const start = Number(axis === "horizontal" ? fragment.left : fragment.top);
    const end = Number(axis === "horizontal" ? fragment.right : fragment.bottom);
    const boxStart = Number(axis === "horizontal" ? boundary.left : boundary.top);
    const boxEnd = Number(axis === "horizontal" ? boundary.right : boundary.bottom);
    const explicitSize = Number(axis === "horizontal" ? fragment.width : fragment.height);
    const size = Number.isFinite(explicitSize) ? Math.max(0, explicitSize) : Math.max(0, end - start);
    if (![start, end, boxStart, boxEnd, size].every(Number.isFinite) || size <= 0) {
      return { overflowPx: 0, outsideRatio: 0, centerOutside: false };
    }
    const before = Math.max(0, boxStart - start);
    const after = Math.max(0, end - boxEnd);
    const center = start + size / 2;
    return {
      overflowPx: Math.max(before, after),
      outsideRatio: Math.min(1, (before + after) / size),
      centerOutside: center < boxStart || center > boxEnd,
    };
  }

  if (isTruncated || isVisuallyHidden || !box || !Array.isArray(fragments) || fragments.length === 0) return null;

  const clipsX = overflowX === "hidden" || overflowX === "clip";
  const clipsY = overflowY === "hidden" || overflowY === "clip";
  const spillsY = overflowY === "visible";
  const scrollsX = overflowX === "auto" || overflowX === "scroll";
  const scrollsY = overflowY === "auto" || overflowY === "scroll";
  let strongest = null;

  for (const fragment of fragments) {
    const horizontal = overflowOf(fragment, box, "horizontal");
    const vertical = overflowOf(fragment, box, "vertical");
    const severeX =
      clipsX &&
      !scrollsX &&
      horizontal.overflowPx > epsilon &&
      (horizontal.centerOutside || horizontal.outsideRatio >= minOutsideRatio);
    const severeY = (clipsY || spillsY) && !scrollsY && vertical.overflowPx > epsilon && vertical.centerOutside;
    const candidates = [
      severeX ? { axis: "horizontal", kind: "clipped-text", overflowPx: horizontal.overflowPx } : null,
      severeY ? { axis: "vertical", kind: "clipped-text", overflowPx: vertical.overflowPx } : null,
    ];
    for (const candidate of candidates) {
      if (candidate && (!strongest || candidate.overflowPx > strongest.overflowPx)) strongest = candidate;
    }
  }

  return strongest;
}

export function classifyMaterialRectEscape({
  rect,
  boundary,
  axes = ["horizontal", "vertical"],
  minOutsidePx = 4,
  minOutsideRatio = 0.2,
}) {
  let strongest = null;
  for (const axis of axes) {
    const start = Number(axis === "horizontal" ? rect?.left : rect?.top);
    const end = Number(axis === "horizontal" ? rect?.right : rect?.bottom);
    const boundaryStart = Number(axis === "horizontal" ? boundary?.left : boundary?.top);
    const boundaryEnd = Number(axis === "horizontal" ? boundary?.right : boundary?.bottom);
    const explicitSize = Number(axis === "horizontal" ? rect?.width : rect?.height);
    const size = Number.isFinite(explicitSize) ? Math.max(0, explicitSize) : Math.max(0, end - start);
    if (![start, end, boundaryStart, boundaryEnd, size].every(Number.isFinite) || size <= 0) continue;
    const before = Math.max(0, boundaryStart - start);
    const after = Math.max(0, end - boundaryEnd);
    const outsidePx = Math.max(before, after);
    const outsideRatio = Math.min(1, (before + after) / size);
    const center = start + size / 2;
    const centerOutside = center < boundaryStart || center > boundaryEnd;
    if (outsidePx < minOutsidePx || (!centerOutside && outsideRatio < minOutsideRatio)) continue;
    const candidate = {
      axis,
      side: before >= after ? "start" : "end",
      overflowPx: outsidePx,
    };
    if (!strongest || candidate.overflowPx > strongest.overflowPx) strongest = candidate;
  }
  return strongest;
}

// Tiny document deltas are cosmetic. A page failure becomes reportable only when meaningful
// content materially escapes the usable viewport; callers establish that content evidence from
// actual visible element bounds.
export function isMaterialPageOverflow({ overflowPx, viewportWidth, hasEscapedContent }) {
  const overflow = Number(overflowPx);
  const width = Number(viewportWidth);
  const materialThreshold = Math.max(24, Number.isFinite(width) ? width * 0.05 : 24);
  return Boolean(hasEscapedContent) && Number.isFinite(overflow) && overflow >= materialThreshold;
}

export function findStableLayoutFindings(first, second) {
  const key = (finding) => `${finding.kind}:${finding.selector}:${finding.axis || ""}`;
  const firstKeys = new Set(
    (Array.isArray(first) ? first : []).filter((finding) => finding?.severity === "error").map(key),
  );
  return (Array.isArray(second) ? second : []).filter(
    (finding) => finding?.severity === "error" && firstKeys.has(key(finding)),
  );
}

export function isNearTotalOcclusion({ occludedSamples, totalSamples, minSamples = 5, minRatio = 0.9 }) {
  const occluded = Number(occludedSamples);
  const total = Number(totalSamples);
  return Number.isFinite(occluded) && Number.isFinite(total) && total >= minSamples && occluded / total >= minRatio;
}

/**
 * Whether a picked/dropped/pasted file is within the client-side byte limit, and
 * the message to show if not. Returns "" when the file is acceptable.
 *
 * @param {number} size the file's byte length (`File.size`)
 * @param {number} maxBytes the limit; <= 0 or non-finite means "no client limit"
 * @returns {string} "" if acceptable, else a human-readable error
 */
export function attachmentSizeError(size, maxBytes) {
  const cap = Number(maxBytes);
  if (!Number.isFinite(cap) || cap <= 0) return "";
  const n = Number(size);
  if (!Number.isFinite(n) || n <= cap) return "";
  // Inlined formatter: a serialized SDK helper may reference only its own args and
  // browser globals, never a non-exported sibling.
  const limit = cap >= 1024 * 1024 ? Math.round(cap / (1024 * 1024)) + " MB" : Math.round(cap / 1024) + " KB";
  return "Image is larger than the " + limit + " limit";
}

/**
 * Decide the fate of a whole batch of picked/dropped files in ONE pass, so the card
 * can apply them and render once instead of re-rendering the entire chip DOM per file
 * (O(N²) on a large multi-drop, D7). Each decision is `skip` (wrong mime), `error`
 * (over the size limit, with the message), `cap` (would exceed the per-prompt count),
 * or `accept` (carry the file forward to upload). The count cap is honored ACROSS the
 * batch, not reset per file.
 *
 * @param {ArrayLike<any>} files
 * @param {{ currentCount?: number, maxCount?: number, maxBytes?: number, accepted?: Record<string, boolean> }} options
 * @returns {Array<{ kind: string, file?: any, error?: string }>}
 */
export function classifyAttachmentBatch(files, options = {}) {
  const { currentCount = 0, maxCount = Infinity, maxBytes = 0, accepted = {} } = options;
  const decisions = [];
  let count = currentCount;
  for (const file of Array.from(files || [])) {
    if (!file || !accepted[file.type]) {
      decisions.push({ kind: "skip" });
      continue;
    }
    const error = attachmentSizeError(file.size, maxBytes);
    if (error) {
      decisions.push({ kind: "error", error });
      continue;
    }
    if (count >= maxCount) {
      decisions.push({ kind: "cap" });
      continue;
    }
    count += 1;
    decisions.push({ kind: "accept", file });
  }
  return decisions;
}

/**
 * Split a drop/paste into the images the card can attach and the names of the
 * files it cannot.
 *
 * Both halves are always reported. A mixed drop (a screenshot alongside a PDF)
 * used to accept the images and say nothing about the rest, because the
 * unsupported branch only ran when NO image was found - so the companion files
 * vanished with no feedback. The card attaches what it can and raises a visible
 * error chip for each file it cannot, rather than silently dropping either half.
 *
 * @param {{ files?: ArrayLike<any>, items?: ArrayLike<any> }|null|undefined} dataTransfer
 * @param {Record<string, boolean>} acceptedMime
 * @returns {{ images: any[], unsupported: string[] }}
 */
export function partitionDroppedFiles(dataTransfer, acceptedMime) {
  const accepted = acceptedMime || {};
  const images = [];
  const unsupported = [];
  if (!dataTransfer) return { images, unsupported };
  const files = Array.from(dataTransfer.files || []).filter(Boolean);
  for (const file of files) {
    if (accepted[file.type]) images.push(file);
    else unsupported.push(file.name || "file");
  }
  if (!files.length) {
    // Pasted screenshots arrive as items, not files, in some browsers.
    for (const item of Array.from(dataTransfer.items || [])) {
      if (!item || item.kind !== "file") continue;
      if (accepted[item.type]) {
        const file = item.getAsFile();
        if (file) images.push(file);
      } else {
        unsupported.push("file");
      }
    }
  }
  return { images, unsupported };
}

/**
 * Build the accepted-image lookups the annotation card needs from the server's
 * `ACCEPTED_IMAGE_MIME` list, threaded in by `createSdkJs`.
 *
 * The card's paste/drop filter and its file picker's `accept` attribute both come
 * from the returned value, so no surface can offer a format another one refuses.
 * The literal is only the unwired fallback (a direct `createArtifactSdk` call in a
 * unit test), matching how the count and byte caps behave.
 *
 * @param {string[]|null|undefined} list
 * @returns {{ mimes: string[], accepted: Record<string, boolean>, accept: string }}
 */
export function acceptedImageTypes(list) {
  const named = (Array.isArray(list) ? list : []).map(String).filter(Boolean);
  const mimes = named.length ? named : ["image/png", "image/jpeg", "image/webp"];
  /** @type {Record<string, boolean>} */
  const accepted = {};
  for (const mime of mimes) accepted[mime] = true;
  return { mimes, accepted, accept: mimes.join(",") };
}

/**
 * Split a paste over the annotation textarea into the images it can attach and
 * whether the browser's own text paste must be preserved.
 *
 * A screenshot pasted alone should not also drop its (usually empty or
 * placeholder) text into the textarea, so that paste is consumed. A paste that
 * carries real text alongside an image is a mixed paste: the image attaches AND
 * the text must still land, so the default is left intact.
 *
 * Placeholder text includes the pasted files' own names: Finder/Explorer file
 * copies put the file's name or full path in text/plain, and keeping it would
 * silently paste a filesystem path beside the attached image. Text is kept
 * only when at least one line is not a pasted image's name or path.
 *
 * @param {{ files?: ArrayLike<any>, items?: ArrayLike<any>, getData?: (type: string) => string }|null|undefined} clipboardData
 * @param {Record<string, boolean>} acceptedMime
 * @returns {{ images: any[], keepTextPaste: boolean }}
 */
export function planClipboardPaste(clipboardData, acceptedMime) {
  const { images } = partitionDroppedFiles(clipboardData, acceptedMime);
  const text = clipboardData && clipboardData.getData ? clipboardData.getData("text/plain") : "";
  const lines = String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const names = images.map((file) => String((file && file.name) || "")).filter(Boolean);
  const keepTextPaste =
    lines.length > 0 &&
    !(
      names.length > 0 &&
      lines.every((line) =>
        names.some((name) => line === name || line.endsWith("/" + name) || line.endsWith("\\" + name)),
      )
    );
  return { images, keepTextPaste };
}

/**
 * Decide whether an incoming `lavish:attachmentResult` may be applied to this
 * document's chips. Two independent conditions, both required:
 *
 * 1. It came from the chrome (`event.source === parent`). The SDK's listener is on
 *    `window`, so without this the artifact can post to ITSELF and hand its own
 *    chips any server id - the upload mediation the chrome performs is bypassed.
 * 2. It carries THIS document's upload nonce. Chip ids (`att-1`, `att-2`, ...)
 *    restart on every document load, so a result still in flight across an iframe
 *    reload would otherwise match a brand-new chip by id alone and mark it ready
 *    with the previous document's image. The nonce is minted per document, so a
 *    pre-reload result can never match.
 *
 * The nonce is compared by exact string identity - no coercion, no truthiness -
 * so a hostile `{nonce: true}` or `{nonce: [realNonce]}` cannot pass.
 *
 * @param {{ source?: unknown, data?: { nonce?: unknown } }} event the message event
 * @param {{ parentWindow?: unknown, nonce?: string }} context this document's upload identity
 * @returns {boolean}
 */
// A list rebuilt while the keyboard is on one of its controls puts the keyboard back on the control
// that replaced it, the one with the same data-focus-key. Without this the browser drops focus onto
// the page body, where Escape and Tab start over. The list's own root says what has focus, so this
// holds inside the annotation card's shadow root. The chrome carries the same helper.
/**
 * @param {HTMLElement} container
 * @param {() => void} rebuild
 */
export function rebuildKeepingFocus(container, rebuild) {
  const focused = /** @type {HTMLElement | null} */ (
    /** @type {Document | ShadowRoot} */ (container.getRootNode()).activeElement
  );
  const focusKey = focused && container.contains(focused) ? focused.dataset.focusKey : undefined;
  rebuild();
  if (!focusKey) return;
  for (const control of container.querySelectorAll("[data-focus-key]")) {
    if (/** @type {HTMLElement} */ (control).dataset.focusKey !== focusKey) continue;
    /** @type {HTMLElement} */ (control).focus();
    return;
  }
}

export function isTrustedAttachmentResult(event, context = {}) {
  if (!event || !context.parentWindow || event.source !== context.parentWindow) return false;
  const expected = context.nonce;
  if (typeof expected !== "string" || !expected) return false;
  const actual = (event.data || {}).nonce;
  return typeof actual === "string" && actual === expected;
}

/**
 * @param {{ itemCount?: number, maxCount?: number, capRejected?: boolean, queueBlocked?: boolean, hasPending?: boolean, hasErrors?: boolean }} [state]
 * @returns {string}
 */
export function deriveAttachmentNoticeState(state = {}) {
  const itemCount = Number(state.itemCount) || 0;
  const maxCount = Number(state.maxCount) || 0;
  if (state.queueBlocked && state.hasPending) return "Waiting for an image to finish uploading…";
  if (state.queueBlocked && state.hasErrors) return "An image couldn't be attached. Retry or remove it before queuing.";
  if (state.capRejected && maxCount > 0 && itemCount >= maxCount)
    return "You can attach up to " + maxCount + " image" + (maxCount === 1 ? "" : "s") + ".";
  return "";
}

/**
 * @param {*} deriveQueueKey
 * @param {*} [isNativeInteractive]
 * @param {*} [mermaid]
 * @param {number} [artifactRevision]
 * @param {string} [artifactLoadToken]
 * @param {string} [sessionKey]
 * @param {{ maxAttachmentCount?: number, maxAttachmentBytes?: number, acceptedImageMime?: string[], board?: { shadowCss: string, fontFaces: string, accent: string, scrollbarThumb: string, scrollbarTrack: string }, pageDefaults?: { background: string, color: string, scheme: string } }} [options]
 */
export function createArtifactSdk(
  deriveQueueKey,
  isNativeInteractive = isNativeInteractiveControl,
  mermaid = mermaidHelpers,
  artifactRevision = 0,
  artifactLoadToken = "",
  sessionKey = "",
  options = {},
) {
  const { isMermaidSvg, mermaidNodeFrom, mermaidNodeElement } = mermaid;
  function postArtifactMessage(type, payload = {}) {
    parent.postMessage({ type, ...payload, artifact_load_token: String(artifactLoadToken || "") }, "*");
  }
  // The Code Goblins board's look, by value: the server reads it from the board's own token block
  // and copied rules (src/board-tokens.css, src/board-components.css) and hands it over here.
  const board = options.board;
  if (!board) throw new Error("the SDK needs the board's look: pass options.board");
  // A page that sets no colours of its own is shown on the frame's page colours rather than the
  // browser's white sheet, read before the SDK adds anything to the page and before the chrome
  // lifts its curtain. The page's bytes are untouched and anything it says still wins.
  if (options.pageDefaults && !pageSetsItsOwnColors(document, (element) => getComputedStyle(element))) {
    const defaults = document.createElement("style");
    defaults.id = "lavish-page-defaults";
    defaults.textContent = pageDefaultsCss(options.pageDefaults);
    const head = document.head || document.documentElement;
    head.insertBefore(defaults, head.firstChild);
  }
  // The board's line icons (code-goblins frontend/src/Icon.tsx), drawn by its `.icon` rule.
  const boardIcon = (path) =>
    '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="' + path + '"/></svg>';
  const SEND_ICON = boardIcon("M20.5 3.5 10.5 13.5M20.5 3.5l-6.5 17-3.5-7-7-3.5Z");
  const CLOSE_ICON = boardIcon("M6 6l12 12M18 6 6 18");
  const COMMENT_ICON = boardIcon(
    "M5 4.5h14A1.5 1.5 0 0 1 20.5 6v9a1.5 1.5 0 0 1-1.5 1.5h-7l-4.5 3.5v-3.5H5A1.5 1.5 0 0 1 3.5 15V6A1.5 1.5 0 0 1 5 4.5Z",
  );
  const CHECK_ICON = boardIcon("M5 12.5 9.5 17 19 7.5");
  const PLUS_ICON = boardIcon("M12 5v14M5 12h14");
  const EXIT_ICON = boardIcon("M9 20.5H5.5a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2H9M16 16.5l4.5-4.5L16 7.5M20.5 12H9");
  const CHECK_DOUBLE_ICON = boardIcon("M2 12.5 6.5 17 16 7.5M11.5 16l1 1L22 7.5");
  const CLOCK_ICON = boardIcon("M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17ZM12 7.5V12l3 2");
  const WARNING_ICON = boardIcon(
    "M10.3 4.5 2.8 17.6A2 2 0 0 0 4.5 20.5h15a2 2 0 0 0 1.7-2.9L13.7 4.5a2 2 0 0 0-3.4 0ZM12 9.5v4.5M12 17.2v.3",
  );
  let annotationMode = true;
  let hovered = null;
  let selected = null;
  let ignoreNextClick = false;
  let shadow = null;
  // The pin: the board's comment mark, on the corner of whatever a click would annotate. While
  // a card is up it comes back to what that card is about: an element or a text range.
  let pin = null;
  /** @type {{ getBoundingClientRect: () => DOMRect } | null} */
  let annotated = null;
  // The open card's own actions, for the chrome's requests to commit or clear it.
  /** @type {{ commit: (commitId: string) => boolean, cancel: () => void, isEmpty: () => boolean, holdsImage: () => boolean } | null} */
  let activeCard = null;
  let reportedSelection = "";
  // Words typed into a card that was cancelled, kept for that element's next card as the board
  // keeps a cancelled diff comment.
  const cancelledDrafts = new Map();
  // The question cards drawn for the choices this page declares, and what was picked on each.
  /** @type {Array<{ question: { id: string, question: string, detail: string, asker: string, options: string[], recommended: string }, form: HTMLElement, selection: string, written: string, answered: string, pending: string, pendingImages: string, noteId: string, status: string, sawSending: boolean, box: ReturnType<typeof mountMessageBox> | null, restoredImages: Array<{ id: string, name: string }>, holdsUnreadyImage: () => boolean, render: () => void, follow: (status: string) => void }>} */
  const choiceCards = [];
  const NOTE_ID_PREFIX = Date.now().toString(36) + "-";
  let noteCounter = 0;
  let counter = 0;
  const ids = new WeakMap();

  // Image attachments for a message box on the page. These are UX guides only - the
  // server re-validates size and enforces the per-prompt count/byte caps at queue
  // time (see attachment-store.js), rejecting the entire send batch on a mismatch
  // so the chrome can preserve the queue and surface the correction to the user.
  // The count cap mirrors the server's LAVISH_AXI_MAX_ATTACHMENTS_PER_PROMPT, passed
  // in via createSdkJs (W1); the literal 4 is only the fallback when the SDK runs
  // without that wiring (e.g. a unit-test call to createArtifactSdk).
  const ATTACHMENT_MAX_COUNT =
    Number.isFinite(options.maxAttachmentCount) && options.maxAttachmentCount > 0 ? options.maxAttachmentCount : 4;
  // The per-image byte limit, threaded from the server via createSdkJs. 0 means "no
  // client-side gate" (the server still enforces its own cap); it is the fallback
  // when the SDK runs unwired, e.g. a direct createArtifactSdk unit call. Checking
  // it in add() BEFORE reading the file is what stops a multi-GB drop from being
  // allocated and structured-cloned into the chrome ahead of any rejection.
  const ATTACHMENT_MAX_BYTES =
    Number.isFinite(options.maxAttachmentBytes) && options.maxAttachmentBytes > 0 ? options.maxAttachmentBytes : 0;
  const ATTACHMENT_IMAGE_TYPES = acceptedImageTypes(options.acceptedImageMime);
  const ATTACHMENT_ACCEPTED_MIME = ATTACHMENT_IMAGE_TYPES.accepted;
  // Minted once per document load and stamped on every upload, so a result the
  // chrome posts back can be tied to the exact document that asked for it. Chip
  // ids restart at att-1 on each load, so they cannot do this on their own: an
  // upload still in flight across a live-reload would otherwise land on a new
  // document's first chip. `randomUUID` needs a secure context, which the
  // sandboxed artifact frame is not guaranteed to be, hence the fallback - this
  // value only has to be unique per document, never unguessable.
  const ATTACHMENT_NONCE =
    typeof crypto !== "undefined" && crypto.randomUUID
      ? crypto.randomUUID()
      : "n" + Math.random().toString(36).slice(2) + Date.now().toString(36);
  let attachmentLocalCounter = 0;
  // The controllers of the message boxes on the page, so upload results routed from the chrome
  // reach the right chips. Chip ids are minted from one counter, so only the box that asked knows
  // a result's id.
  const attachmentControllers = new Set();
  // What the chrome last said of dictation, which a box's voice bubble is drawn from. The page has
  // no microphone of its own, so the chrome listens for it and keeps the recent dictations.
  let pageVoice = {
    supported: false,
    secure: true,
    listening: false,
    phase: "idle",
    mode: "hold",
    disabled: false,
    problem: "",
    canCopy: false,
    dictations: [],
  };
  // Each message box on the page has a voice bubble and the text it dictates into. The chrome
  // listens for one box at a time: the one he is in, which is the open card or the box he last put
  // the cursor in.
  let voiceBoxSequence = 0;
  /** @typedef {{ id: string, selection: { start: number, end: number } | null, lastCaptureId: number, bubble: ReturnType<typeof createVoiceBubble>, textarea: HTMLTextAreaElement, notify: (message: string, isProblem?: boolean) => void, onChange: () => void }} VoiceBox */
  /** @type {Set<VoiceBox>} */
  const voiceBoxes = new Set();
  /** @type {VoiceBox | null} */
  let activeVoice = null;
  // The open annotation card's message box.
  /** @type {ReturnType<typeof mountMessageBox> | null} */
  let cardBox = null;
  // What a message box on the page needs beyond the board's own styles: its image chips, its
  // drop outline and its notice line. Every shadow root a box is drawn in takes these.
  const PAGE_BOX_CSS =
    ".lavish-box{display:contents}.is-dropping{outline:2px dashed var(--accent-green);outline-offset:3px}.lavish-hint{flex:1;font-size:.9375rem}.lavish-hint-alert{color:var(--amber);font-weight:700}" +
    ".lavish-attachments{display:grid;gap:8px;max-height:176px;overflow-y:auto}.lavish-attachment-chip{display:flex;align-items:center;gap:10px;padding:6px 8px;border:1px solid var(--glass-border);border-radius:var(--radius);background:var(--field-bg);font-size:.9375rem}.lavish-attachment-chip.is-error{border-color:var(--red)}.lavish-attachment-thumb{width:36px;height:36px;border-radius:6px;object-fit:cover;flex:0 0 auto}.lavish-attachment-thumb-empty{display:inline-block}.lavish-attachment-body{display:grid;min-width:0;flex:1 1 auto}.lavish-attachment-name{font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.lavish-attachment-status{color:var(--muted)}.lavish-attachment-status-error{color:var(--red)}.lavish-attachment-retry{flex:0 0 auto;min-height:32px;padding:2px 10px}.lavish-attachment-remove{flex:0 0 auto;display:grid;place-items:center;width:30px;height:30px;min-height:30px;padding:0;border-radius:50%;border-color:transparent;background:transparent}.lavish-attachment-remove:hover{background:#ffffff0f}.lavish-attachment-remove .icon{width:16px;height:16px}";
  // A Copy in a box's list waits for the chrome, which has the clipboard, to say how it went.
  /** @type {{ resolve: (value?: unknown) => void, reject: (reason?: unknown) => void } | null} */
  let pendingCopy = null;

  // A clean, self-contained close glyph: the SVG path is inlined directly (no
  // <use>/sprite/symbol/CSS-mask reference), so it paints inside the sandboxed
  // annotation-card iframe where any external symbol reference would resolve to
  // nothing. The X sits inside a 14-unit viewBox with even margins so it is
  // optically centered in the round button.
  function attachmentChipHtml(item, index) {
    const name = escapeAnnotationText(item.name || "image");
    const thumb = item.url
      ? '<img class="lavish-attachment-thumb" src="' + escapeAnnotationText(item.url) + '" alt="">'
      : '<span class="lavish-attachment-thumb lavish-attachment-thumb-empty" aria-hidden="true"></span>';
    let status = "";
    if (item.status === "uploading") status = '<span class="lavish-attachment-status">Uploading…</span>';
    else if (item.status === "error")
      status =
        '<span class="lavish-attachment-status lavish-attachment-status-error">' +
        escapeAnnotationText(item.error || "Upload failed") +
        "</span>";
    // Only a real (retryable) upload gets a Retry button; a rejected non-image has no file.
    const retry =
      item.status === "error" && item.file
        ? '<button type="button" class="lavish-attachment-retry" data-attachment-retry="' +
          index +
          '" data-focus-key="retry:' +
          item.localId +
          '">Retry</button>'
        : "";
    return (
      '<div class="lavish-attachment-chip' +
      (item.status === "error" ? " is-error" : "") +
      '">' +
      thumb +
      '<span class="lavish-attachment-body"><span class="lavish-attachment-name" title="' +
      name +
      '">' +
      name +
      "</span>" +
      status +
      "</span>" +
      retry +
      '<button type="button" class="lavish-attachment-remove" data-attachment-remove="' +
      index +
      '" data-focus-key="remove:' +
      item.localId +
      '" aria-label="Remove image" title="Remove">' +
      CLOSE_ICON +
      "</button></div>"
    );
  }

  // Per-box image attachment state. Captures files, renders chips, drives uploads
  // through the chrome (which owns the same-origin server round trip), and reports
  // which uploads are ready to ride along with the queued prompt.
  /**
   * @param {HTMLElement} listEl
   * @param {{ notify?: (message: string) => void, onLayout?: () => void }} [config]
   */
  function makeAttachmentsController(listEl, { notify = () => {}, onLayout = () => {} } = {}) {
    const items = [];
    let capRejected = false;
    let queueBlocked = false;

    function render() {
      if (items.length < ATTACHMENT_MAX_COUNT) capRejected = false;
      if (!hasPending() && !hasErrors()) queueBlocked = false;
      notify(
        deriveAttachmentNoticeState({
          itemCount: items.length,
          maxCount: ATTACHMENT_MAX_COUNT,
          capRejected,
          queueBlocked,
          hasPending: hasPending(),
          hasErrors: hasErrors(),
        }),
      );
      rebuildKeepingFocus(listEl, () => {
        listEl.innerHTML = items.map((item, index) => attachmentChipHtml(item, index)).join("");
      });
      listEl.hidden = items.length === 0;
      for (const button of listEl.querySelectorAll("[data-attachment-remove]")) {
        button.addEventListener("click", () => removeAt(Number(button.getAttribute("data-attachment-remove"))));
      }
      for (const button of listEl.querySelectorAll("[data-attachment-retry]")) {
        button.addEventListener("click", () => retryAt(Number(button.getAttribute("data-attachment-retry"))));
      }
      // Chip rows change the card's height, so let the card re-clamp itself back
      // inside the viewport (W3) - otherwise a grown card can push Queue/Cancel off
      // the bottom of the frame.
      onLayout();
    }

    function upload(item) {
      item.status = "uploading";
      item.error = "";
      render();
      item.file
        .arrayBuffer()
        .then((bytes) => {
          if (!items.includes(item)) return;
          // Route through postArtifactMessage so the message carries the current
          // artifact_load_token - the chrome drops any artifact message without it
          // before the upload handler ever runs.
          postArtifactMessage("lavish:uploadAttachment", {
            nonce: ATTACHMENT_NONCE,
            localId: item.localId,
            name: item.name,
            mime: item.mime,
            bytes,
          });
        })
        .catch(() => {
          if (!items.includes(item)) return;
          item.status = "error";
          item.error = "Could not read image";
          render();
        });
    }

    // Append the chips for a whole batch, then render ONCE and start the uploads. The
    // per-file decision (mime / size / count cap) is made by classifyAttachmentBatch;
    // this only materializes chips + object URLs. A size error becomes a dismissible
    // chip (the oversized file is never read - see round-7 (a)); a cap rejection sets
    // the notice; accepted files upload. Uploads are count-capped (<= ATTACHMENT_MAX_COUNT),
    // so the render-per-upload they trigger is bounded, not O(N).
    function addFiles(fileList) {
      const files = [...(fileList || [])];
      const decisions = classifyAttachmentBatch(files, {
        currentCount: items.length,
        maxCount: ATTACHMENT_MAX_COUNT,
        maxBytes: ATTACHMENT_MAX_BYTES,
        accepted: ATTACHMENT_ACCEPTED_MIME,
      });
      const toUpload = [];
      let added = false;
      for (const decision of decisions) {
        if (decision.kind === "cap") {
          capRejected = true;
        } else if (decision.kind === "error") {
          items.push({
            localId: "att-" + ++attachmentLocalCounter,
            file: null,
            name: decision.file?.name || "image",
            mime: "",
            status: "error",
            id: "",
            error: decision.error,
            url: "",
          });
        } else if (decision.kind === "accept") {
          const item = {
            localId: "att-" + ++attachmentLocalCounter,
            file: decision.file,
            name: decision.file.name || "image",
            mime: decision.file.type,
            status: "uploading",
            id: "",
            error: "",
            url: URL.createObjectURL(decision.file),
          };
          items.push(item);
          toUpload.push(item);
          added = true;
        }
      }
      render();
      for (const item of toUpload) upload(item);
      return added;
    }

    function removeAt(index) {
      const item = items[index];
      if (!item) return;
      if (item.url) URL.revokeObjectURL(item.url);
      items.splice(index, 1);
      render();
    }

    function retryAt(index) {
      if (items[index] && items[index].file) upload(items[index]);
    }

    // Surface dropped non-images as dismissible UNSUPPORTED_TYPE error chips (no file,
    // so no thumbnail and no retry) instead of letting the browser open them. Batched:
    // a mixed drop of many unsupported files pushes all chips, then renders ONCE, so N
    // rejections cost one DOM rebuild rather than N (D7).
    function rejectUnsupportedBatch(names) {
      for (const name of names || []) {
        items.push({
          localId: "att-" + ++attachmentLocalCounter,
          file: null,
          name: name || "file",
          mime: "",
          status: "error",
          id: "",
          error: "UNSUPPORTED_TYPE",
          url: "",
        });
      }
      render();
    }

    function rejectUnsupported(name) {
      rejectUnsupportedBatch([name]);
    }

    function handleResult(localId, ok, id, error) {
      const item = items.find((entry) => entry.localId === localId);
      if (item) {
        if (ok && id) {
          item.status = "ready";
          item.id = String(id);
          item.error = "";
        } else {
          item.status = "error";
          item.error = String(error || "Upload failed");
        }
        render();
      }
    }

    function collectReady() {
      return items
        .filter((item) => item.status === "ready" && item.id)
        .map((item) => ({ id: item.id, name: item.name }));
    }

    function hasReady() {
      return items.some((item) => item.status === "ready" && item.id);
    }

    // Any chip still mid-flight. Queuing while one is uploading would silently drop
    // it (collectReady excludes it, and closeCard destroys the controller), so the
    // send path gates on this (R2.4).
    function hasPending() {
      return items.some((item) => item.status === "uploading");
    }

    // Any chip in the error state - a failed upload (retryable) or a rejected
    // non-image. collectReady drops these and closeCard destroys the card, so queuing
    // while one is present would silently discard the failed attachment along with its
    // retry/remove UI; the send path gates on this and keeps the card open (W2).
    function hasErrors() {
      return items.some((item) => item.status === "error");
    }

    function setQueueBlocked(value) {
      queueBlocked = Boolean(value);
      render();
    }

    // Images a note already carries, back as ready chips: there is no file to show or to upload
    // again, only the attachment the server holds under each id.
    function seed(refs) {
      for (const ref of refs) {
        if (items.length >= ATTACHMENT_MAX_COUNT) break;
        items.push({
          localId: "att-" + ++attachmentLocalCounter,
          file: null,
          name: ref.name || "image",
          mime: "",
          status: "ready",
          id: ref.id,
          error: "",
          url: "",
        });
      }
      render();
    }

    function destroy() {
      for (const item of items) if (item.url) URL.revokeObjectURL(item.url);
      items.length = 0;
    }

    render();
    return {
      addFiles,
      rejectUnsupported,
      rejectUnsupportedBatch,
      handleResult,
      collectReady,
      hasReady,
      hasPending,
      hasErrors,
      setQueueBlocked,
      seed,
      destroy,
    };
  }

  // The one message box, drawn on the page: the field, the paperclip, pasted and dropped images
  // with their chips, and the voice bubble. The annotation card and a question's written answer
  // both mount this one, so neither has a part of its own. `notify` says an image or voice problem
  // on the caller's own notice line, and `onChange` runs after anything changes what the box
  // holds: typing, dictation, a recent dictation pasted back, or an image.
  /**
   * @param {HTMLElement} host
   * @param {{ id: string, placeholder: string, dropZone: HTMLElement, notify: (message: string, isProblem?: boolean) => void, onLayout?: () => void, onChange?: () => void }} config
   */
  function mountMessageBox(host, { id, placeholder, dropZone, notify, onLayout = () => {}, onChange = () => {} }) {
    host.innerHTML =
      messageBoxHtml({ id, placeholder, accept: ATTACHMENT_IMAGE_TYPES.accept }) +
      '<div class="lavish-attachments" data-attachments hidden></div>';
    const part = (name) => /** @type {HTMLElement} */ (host.querySelector("#" + id + name));
    const textarea = /** @type {HTMLTextAreaElement} */ (part("Input"));
    const attachInput = /** @type {HTMLInputElement} */ (part("AttachInput"));
    // The chips draw once while the controller is made, before there is a box to speak of.
    let isMounted = false;
    const attachments = makeAttachmentsController(
      /** @type {HTMLElement} */ (host.querySelector("[data-attachments]")),
      {
        notify,
        onLayout: () => {
          onLayout();
          if (isMounted) onChange();
        },
      },
    );
    attachmentControllers.add(attachments);
    /** @type {VoiceBox} */
    const voice = {
      id: ATTACHMENT_NONCE + ":" + ++voiceBoxSequence,
      selection: null,
      lastCaptureId: 0,
      bubble: createVoiceBubble(
        {
          field: part("Field"),
          dock: part("VoiceDock"),
          button: /** @type {HTMLButtonElement} */ (part("Voice")),
          bars: part("VoiceBars"),
          card: part("VoiceRecent"),
          list: part("VoiceRecentList"),
          empty: part("VoiceRecentEmpty"),
          close: /** @type {HTMLButtonElement} */ (part("VoiceRecentClose")),
        },
        {
          dictations: () => pageVoice.dictations,
          paste: (text) => {
            insertDictatedText(textarea, text);
            onChange();
          },
          toggle: () => {
            takeVoice(voice);
            reportSelection();
            requestDictation("toggle");
          },
          cancel: () => {
            if (activeVoice === voice) requestDictation("cancel");
          },
          get copy() {
            return pageVoice.canCopy ? copyThroughChrome : null;
          },
          fit: (voiceCard) => fitVoiceCard(voiceCard, part("Field")),
          rebuildKeepingFocus,
        },
      ),
      textarea,
      notify,
      onChange,
    };
    voiceBoxes.add(voice);
    voice.bubble.render(voiceStateFor(voice));
    textarea.addEventListener("focus", () => {
      takeVoice(voice);
      reportSelection();
    });
    textarea.addEventListener("input", () => {
      if (activeVoice === voice) requestDictation("cancel");
      onChange();
    });

    part("Attach").onclick = () => attachInput.click();
    attachInput.addEventListener("change", () => {
      attachments.addFiles(attachInput.files);
      attachInput.value = "";
    });
    textarea.addEventListener("paste", (event) => {
      const { images, keepTextPaste } = planClipboardPaste(event.clipboardData, ATTACHMENT_ACCEPTED_MIME);
      if (images.length && attachments.addFiles(images) && !keepTextPaste) event.preventDefault();
    });
    dropZone.addEventListener("dragover", (event) => {
      // Accept ANY file drag so the drop lands on the box (and is preventable)
      // instead of the browser navigating to a dropped non-image.
      if (dataTransferHasFiles(event.dataTransfer)) {
        event.preventDefault();
        dropZone.classList.add("is-dropping");
      }
    });
    dropZone.addEventListener("dragleave", (event) => {
      if (event.target === dropZone) dropZone.classList.remove("is-dropping");
    });
    dropZone.addEventListener("drop", (event) => {
      // Intercept every drop over the box so a dropped PDF/other file can never
      // navigate the frame away, then partial-accept: attach the images and raise
      // one UNSUPPORTED_TYPE chip per file that cannot be attached.
      event.preventDefault();
      dropZone.classList.remove("is-dropping");
      const { images, unsupported } = partitionDroppedFiles(event.dataTransfer, ATTACHMENT_ACCEPTED_MIME);
      if (images.length) attachments.addFiles(images);
      if (unsupported.length) attachments.rejectUnsupportedBatch(unsupported);
      // Some drags expose no enumerable files or items (only a "Files" type hint),
      // so nothing can be partitioned; still tell the user the drop was refused.
      if (!images.length && !unsupported.length && dataTransferHasFiles(event.dataTransfer)) {
        attachments.rejectUnsupported("file");
      }
    });
    isMounted = true;

    return {
      textarea,
      attachments,
      voice,
      // An image still uploading, or one that failed: adding the note now would drop it.
      holdsUnreadyImage: () => attachments.hasPending() || attachments.hasErrors(),
      destroy() {
        releaseVoice(voice);
        voice.bubble.dispose();
        voiceBoxes.delete(voice);
        attachmentControllers.delete(attachments);
        attachments.destroy();
      },
    };
  }

  // The chrome listens for the box he is in. Another box's bubble rests meanwhile.
  function voiceStateFor(voice) {
    return voice === activeVoice ? pageVoice : { ...pageVoice, listening: false, phase: "idle", problem: "" };
  }

  function renderVoiceBubbles() {
    for (const voice of voiceBoxes) {
      voice.bubble.render(voiceStateFor(voice));
      voice.bubble.refresh();
    }
  }

  // The caller tells the chrome, which stops listening for the box he left.
  function takeVoice(voice) {
    if (activeVoice === voice) return;
    if (activeVoice) activeVoice.selection = null;
    activeVoice = voice;
    renderVoiceBubbles();
  }

  // A box that stops being reachable gives up the microphone, so the chrome stops listening for
  // it and no dictated words land where he cannot see them.
  function releaseVoice(voice) {
    if (activeVoice !== voice) return;
    requestDictation("cancel");
    activeVoice = null;
    renderVoiceBubbles();
  }

  function uid(el) {
    if (!ids.has(el)) ids.set(el, String(++counter));
    return ids.get(el);
  }

  function escapeAnnotationText(value) {
    return String(value).replace(
      /[&<>"']/g,
      (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char],
    );
  }

  function selector(el) {
    if (!el || !el.tagName) return "";

    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && parts.length < 5) {
      let part = node.tagName.toLowerCase();
      if (node.id) {
        part += "#" + CSS.escape(node.id);
        parts.unshift(part);
        break;
      }

      const parent = node.parentElement;
      if (parent) {
        const same = [...parent.children].filter((x) => x.tagName === node.tagName);
        if (same.length > 1) part += ":nth-of-type(" + (same.indexOf(node) + 1) + ")";
      }
      parts.unshift(part);
      node = parent;
    }

    return parts.join(" > ");
  }

  // `table` is opt-in because resolving a cell's row and column walks the whole table, while
  // `snapshot()` calls this for every element in the document and reads only uid/tag/text.
  function context(el, { table = false } = {}) {
    const base = {
      uid: uid(el),
      selector: selector(el),
      tag: (el.tagName || "").toLowerCase(),
      text: (el.innerText || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 240),
    };

    // Semantic table coordinates are extra context, never a replacement identity: the highlight
    // outlines the element the reviewer clicked, so its selector, tag, and text must keep
    // describing that exact element rather than being coarsened up to the enclosing cell.
    const tableTarget = table ? tableCellTarget(el, selector) : null;
    if (tableTarget) base.target = tableTarget;

    const mermaidNode = mermaidNodeFrom(el, selector);
    if (mermaidNode) {
      base.tag = "mermaid-node";
      base.text = mermaidNode.label || base.text;
      base.target = mermaidNode;
    }

    return base;
  }

  // Hover and click must outline the exact element they annotate. Clicking inside
  // a Mermaid diagram annotates the whole <g> node, so resolve a raw event target
  // up to that node before highlighting; every other element annotates itself.
  function annotationTargetEl(el) {
    return mermaidNodeElement(el) || el;
  }

  // ---------------------------------------------------------------------------
  // Mermaid diagram enhancement: pan/zoom in explore mode, freeze in annotate
  // mode. All of this operates on the rendered SVG only; the saved artifact is
  // never modified, so a diagram still renders identically when opened directly.
  // Node identity/label extraction lives in the injected `mermaid` helpers so it
  // can be unit tested and shared with the server-side target validator.
  // ---------------------------------------------------------------------------

  const mermaidViewports = new WeakMap();

  function findMermaidSvgs() {
    const svgs = new Set();
    for (const svg of document.querySelectorAll("svg")) {
      if (isMermaidSvg(svg)) svgs.add(svg);
    }
    return [...svgs];
  }

  // A minimal, dependency-free viewBox-based pan/zoom. Kept small on purpose:
  // "nodes only" annotation plus freeze-on-annotate means we do not need
  // momentum, gestures, or a full pan/zoom library here. svg-pan-zoom is a
  // documented drop-in upgrade if richer interaction is wanted later.
  function createViewport(svg) {
    const bbox = svg.getBBox ? safeBBox(svg) : null;
    const initial = readViewBox(svg) || (bbox ? { x: bbox.x, y: bbox.y, w: bbox.width, h: bbox.height } : null);
    if (!initial) return null;
    svg.setAttribute("viewBox", `${initial.x} ${initial.y} ${initial.w} ${initial.h}`);

    const view = { ...initial };
    let frozen = false;
    let panning = null;

    function apply() {
      svg.setAttribute("viewBox", `${view.x} ${view.y} ${view.w} ${view.h}`);
    }
    function reset() {
      Object.assign(view, initial);
      apply();
    }
    function zoomAt(clientX, clientY, factor) {
      const rect = svg.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const px = (clientX - rect.left) / rect.width;
      const py = (clientY - rect.top) / rect.height;
      const fx = view.x + view.w * px;
      const fy = view.y + view.h * py;
      const next = Math.min(Math.max(view.w * factor, initial.w / 40), initial.w * 8);
      const scale = next / view.w;
      view.w = next;
      view.h *= scale;
      view.x = fx - (fx - view.x) * scale;
      view.y = fy - (fy - view.y) * scale;
      apply();
    }

    function onWheel(event) {
      if (frozen) return;
      event.preventDefault();
      zoomAt(event.clientX, event.clientY, event.deltaY > 0 ? 1.15 : 1 / 1.15);
    }
    function onPointerDown(event) {
      if (frozen || event.button !== 0) return;
      panning = { x: event.clientX, y: event.clientY, vx: view.x, vy: view.y };
      svg.setPointerCapture?.(event.pointerId);
      svg.style.cursor = "grabbing";
    }
    function onPointerMove(event) {
      if (!panning) return;
      const rect = svg.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      view.x = panning.vx - ((event.clientX - panning.x) / rect.width) * view.w;
      view.y = panning.vy - ((event.clientY - panning.y) / rect.height) * view.h;
      apply();
    }
    function onPointerUp(event) {
      panning = null;
      svg.releasePointerCapture?.(event.pointerId);
      svg.style.cursor = frozen ? "" : "grab";
    }

    svg.addEventListener("wheel", onWheel, { passive: false });
    svg.addEventListener("pointerdown", onPointerDown);
    svg.addEventListener("pointermove", onPointerMove);
    svg.addEventListener("pointerup", onPointerUp);
    svg.addEventListener("pointercancel", onPointerUp);

    function setFrozen(next) {
      frozen = !!next;
      panning = null;
      svg.style.cursor = frozen ? "" : "grab";
      svg.style.touchAction = frozen ? "" : "none";
    }
    setFrozen(false);

    return { reset, setFrozen };
  }

  function safeBBox(svg) {
    try {
      return svg.getBBox();
    } catch {
      return null;
    }
  }

  function readViewBox(svg) {
    const raw = svg.getAttribute?.("viewBox");
    if (!raw) return null;
    const parts = raw
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
    return { x: parts[0], y: parts[1], w: parts[2], h: parts[3] };
  }

  // Inline whiteboard embedding. Each rendered diagram inside a `.mermaid`
  // container is replaced, at view time only, by a nested sandboxed iframe
  // hosting the Excalidraw whiteboard frame - the artifact file keeps its
  // Mermaid source and still renders plain diagrams when opened standalone or
  // exported. The index of the container among `.mermaid` elements in document
  // order is the diagram's identity; the server recovers the matching source
  // from the artifact file. This SDK owns their lifecycle during fullscreen
  // transitions.
  const whiteboardEmbeds = new Map(); // container -> { iframe, index }

  function mermaidContainerIndex(container) {
    return [...document.querySelectorAll(".mermaid")].indexOf(container);
  }

  function whiteboardEmbedHeightPx(svgRect) {
    const headerPx = 96;
    const min = 360;
    const max = Math.max(min, Math.round((window.innerHeight || 800) * 0.8));
    return Math.max(min, Math.min(Math.round(svgRect.height) + headerPx, max));
  }

  function embedWhiteboard(svg) {
    const container = svg.closest(".mermaid");
    if (!container) return;
    const existing = whiteboardEmbeds.get(container);
    if (existing && existing.iframe.isConnected) {
      existing.index = mermaidContainerIndex(container);
      return;
    }
    const index = mermaidContainerIndex(container);
    if (index < 0) return;
    const rect = svg.getBoundingClientRect();
    // Mermaid renders asynchronously; a zero-ish rect means this svg has not
    // been laid out yet. Skip it and retry shortly - layout completion does
    // not necessarily mutate the DOM again, so the observer alone is not a
    // guaranteed wake-up.
    if (rect.height < 40) {
      window.setTimeout(scheduleMermaidEnhance, 150);
      return;
    }
    const iframe = document.createElement("iframe");
    iframe.setAttribute("data-lavish-ui", "whiteboard-inline");
    iframe.setAttribute("title", "Excalidraw whiteboard");
    // Stricter than (and independent of) this artifact frame's own sandbox.
    iframe.setAttribute("sandbox", "allow-scripts allow-popups");
    iframe.src = whiteboardFrameSrc({ index, diagramId: svg.id || "" });
    iframe.style.cssText =
      `display:block;width:100%;height:${whiteboardEmbedHeightPx(rect)}px;border:1px solid rgba(128,128,128,.35);` +
      "border-radius:12px;background:transparent";
    // The design snippet re-renders Mermaid inside the container on theme
    // changes, so the frame lives as a sibling: re-renders stay harmless
    // inside the hidden container instead of destroying the editor.
    container.style.display = "none";
    container.insertAdjacentElement("afterend", iframe);
    whiteboardEmbeds.set(container, { iframe, index, diagramId: svg.id || "" });
  }

  function whiteboardEmbedEntries() {
    return [...whiteboardEmbeds.values()].filter((entry) => entry.iframe.isConnected);
  }

  function whiteboardEntryByIndex(index) {
    return whiteboardEmbedEntries().find((entry) => entry.index === Number(index)) || null;
  }

  function whiteboardFrameSrc(entry) {
    const params = new URLSearchParams({
      diagramIndex: String(entry.index),
      diagramId: String(entry.diagramId || ""),
      // The frame's channel token is bound to this session, so the frame page
      // must be told which session it belongs to.
      key: String(sessionKey || ""),
    });
    return `/whiteboard-frame?${params}`;
  }

  window.addEventListener("message", (event) => {
    if (event.source !== parent) return;
    const msg = event.data || {};
    // While the chrome overlay edits a diagram fullscreen, its inline frame is
    // parked on about:blank so two editors never autosave the same sidecar;
    // resume reboots the frame, which re-inits from the latest saved scene.
    if (msg.type === "lavish:suspendWhiteboard") {
      const target = whiteboardEntryByIndex(msg.diagramIndex);
      if (target) target.iframe.src = "about:blank";
    }
    if (msg.type === "lavish:resumeWhiteboard") {
      const target = whiteboardEntryByIndex(msg.diagramIndex);
      if (target) target.iframe.src = whiteboardFrameSrc(target);
    }
    if (msg.type === "lavish:requestLayoutDiagnostics") scheduleLayoutAudit(true);
  });

  function enhanceMermaid() {
    for (const svg of findMermaidSvgs()) {
      embedWhiteboard(svg);
      if (mermaidViewports.has(svg)) continue;
      const viewport = createViewport(svg);
      if (viewport) {
        viewport.setFrozen(annotationMode);
        mermaidViewports.set(svg, viewport);
      }
    }
  }

  let mermaidEnhanceScheduled = false;
  function scheduleMermaidEnhance() {
    if (mermaidEnhanceScheduled) return;
    mermaidEnhanceScheduled = true;
    const run = () => {
      mermaidEnhanceScheduled = false;
      enhanceMermaid();
    };
    if (typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(run);
    else window.setTimeout(run, 50);
  }

  function setMermaidFrozen(frozen) {
    for (const svg of findMermaidSvgs()) {
      mermaidViewports.get(svg)?.setFrozen(frozen);
    }
  }

  function closestElement(node) {
    if (!node) return document.body;
    if (node.nodeType === 1) return node;
    return node.parentElement || document.body;
  }

  function nodePath(node, root) {
    const path = [];
    let current = node;
    while (current && current !== root) {
      const parentNode = current.parentNode;
      if (!parentNode) break;
      path.unshift([...parentNode.childNodes].indexOf(current));
      current = parentNode;
    }
    return path;
  }

  function rangeBoundary(node, offset) {
    const el = closestElement(node);
    return {
      selector: selector(el),
      path: nodePath(node, el),
      offset: Number(offset) || 0,
    };
  }

  function textSelectionContext(selection) {
    if (!selection || selection.rangeCount === 0) return null;

    const range = selection.getRangeAt(0);
    const text = selection.toString().trim().replace(/\s+/g, " ");
    if (range.collapsed || !text) return null;

    const ancestor = closestElement(range.commonAncestorContainer);
    if (isLavishUi(ancestor) || isLavishAction(ancestor) || isInteractiveControl(ancestor)) return null;

    const commonAncestorSelector = selector(ancestor);
    const target = {
      type: "text-range",
      text,
      selector: commonAncestorSelector,
      commonAncestorSelector,
      start: rangeBoundary(range.startContainer, range.startOffset),
      end: rangeBoundary(range.endContainer, range.endOffset),
    };

    return {
      uid: "",
      selector: commonAncestorSelector,
      tag: "text",
      text: text.slice(0, 240),
      target,
      element: ancestor,
      range: range.cloneRange(),
    };
  }

  function isLavishUi(el) {
    return !!(el && el.closest && el.closest("[data-lavish-ui]"));
  }

  // A page's own option that Scrawl made part of a radio group picks the option, as an action does.
  function isLavishAction(el) {
    return !!(
      el &&
      el.closest &&
      (el.closest("[data-lavish-action]") || el.closest("[data-lavish-choice][role=radio]"))
    );
  }

  // Native interactive controls (radios, checkboxes, inputs, selects, buttons,
  // labels, disclosure summaries, editable regions) should toggle/focus/type
  // natively instead of triggering annotation, just like elements marked with
  // data-lavish-action.
  function isInteractiveControl(el) {
    return isNativeInteractive(el);
  }

  function placePin(rect) {
    const root = ensureShadow();
    if (!pin) {
      pin = document.createElement("span");
      pin.className = "comment-mark lavish-pin";
      pin.innerHTML = COMMENT_ICON;
      root.appendChild(pin);
    }
    // The mark is 22px across and centres itself on its top; it never leaves the viewport.
    pin.style.left = Math.max(2, rect.left - 11) + "px";
    pin.style.top = Math.max(11, rect.top) + "px";
    pin.hidden = false;
  }

  function hidePin() {
    if (pin) pin.hidden = true;
  }

  function highlightElement(el) {
    if (!el) return;
    el.style.outline = "var(--lavish-annotate-outline,2px solid " + board.accent + ")";
    el.style.outlineOffset = "var(--lavish-annotate-offset,2px)";
    placePin(el.getBoundingClientRect());
  }

  function clearHighlight(el) {
    if (el) el.style.outline = "";
  }

  function clearTextHighlight() {
    if (!shadow) return;
    for (const el of [...shadow.querySelectorAll(".lavish-text-highlight")]) el.remove();
  }

  function highlightTextRange(range) {
    clearTextHighlight();
    const root = ensureShadow();
    for (const rect of [...range.getClientRects()]) {
      if (rect.width <= 0 || rect.height <= 0) continue;
      const mark = document.createElement("div");
      mark.className = "lavish-text-highlight";
      mark.style.left = rect.left + "px";
      mark.style.top = rect.top + "px";
      mark.style.width = rect.width + "px";
      mark.style.height = rect.height + "px";
      root.appendChild(mark);
    }
    placePin(range.getBoundingClientRect());
  }

  function setAnnotationMode(enabled) {
    annotationMode = !!enabled;
    let style = document.getElementById("lavish-cursor-style");
    if (annotationMode && !style) {
      style = document.createElement("style");
      style.id = "lavish-cursor-style";
      style.textContent =
        ":root{--lavish-accent:" +
        board.accent +
        ";--lavish-annotate-outline:2px solid var(--lavish-accent);--lavish-annotate-offset:2px}*{cursor:default!important}[data-lavish-action],[data-lavish-action] *{cursor:pointer!important}input,textarea,[contenteditable]:not([contenteditable='false']){cursor:text!important}button,select,label,option,input[type='button'],input[type='submit'],input[type='reset'],input[type='checkbox'],input[type='radio'],input[type='file'],input[type='color'],input[type='range'],input[type='image']{cursor:pointer!important}";
      document.head.appendChild(style);
    }
    if (!annotationMode && style) style.remove();
    if (!annotationMode) closeCard();

    // Freeze Mermaid pan/zoom while annotating so nodes sit at stable screen
    // positions and a click resolves cleanly to one node instead of panning.
    setMermaidFrozen(annotationMode);
  }

  // What is selected, as the chrome may put it on a note: plain fields only, since a text range's
  // context also holds the live element and Range, which a message cannot carry.
  // What a note written now is about, which is what the open card is on, so a note from the
  // Conversation box goes on it too. `card` says the page holds words or images a send must take
  // with it or wait for: the open card, or a written answer whose image is not ready.
  function reportSelection() {
    const c = activeCardContext;
    const report = {
      selection: c
        ? {
            uid: String(c.uid || ""),
            selector: String(c.selector || ""),
            tag: String(c.tag || ""),
            text: String(c.text || ""),
            ...(c.target ? { target: c.target } : {}),
          }
        : null,
      card: Boolean(activeCard) || choiceCards.some((card) => card.holdsUnreadyImage()),
      voice_id: activeVoice?.id || "",
    };
    const key = JSON.stringify(report);
    if (key === reportedSelection) return;
    reportedSelection = key;
    postArtifactMessage("lavish:selection", report);
  }

  function queuePrompt(prompt, options = {}) {
    const originElement = options.element || document.activeElement || document.body;
    /** @type {{ uid: string, prompt: string, selector: string, tag: string, text: string, target?: unknown, attachments?: Array<{ id: string, name?: string }>, _lavishQueueKey?: string, _lavishNoteId?: string }} */
    const item = {
      ...context(originElement),
      prompt: String(prompt || ""),
    };
    const queueKey = typeof deriveQueueKey === "function" ? deriveQueueKey(originElement, options) : "";
    if (queueKey) item._lavishQueueKey = String(queueKey);

    if (options.uid) item.uid = String(options.uid);
    if (options.selector) item.selector = String(options.selector);
    if (options.tag) item.tag = String(options.tag);
    if (options.text) item.text = String(options.text);
    if (options.target) item.target = options.target;
    if (options.noteId) item._lavishNoteId = String(options.noteId);
    if (options.data) item.prompt += "\n\nContext data:\n" + JSON.stringify(options.data, null, 2);
    // Attach only the client-controllable fields (server-vetted id + display name);
    // the chrome forwards these and the server re-resolves each id (see queuePrompts).
    if (Array.isArray(options.attachments) && options.attachments.length) {
      const attachments = options.attachments
        .filter((attachment) => attachment && attachment.id)
        .map((attachment) =>
          attachment.name
            ? { id: String(attachment.id), name: String(attachment.name) }
            : { id: String(attachment.id) },
        );
      if (attachments.length) item.attachments = attachments;
    }

    // A note committed for a send names that send's request, so it joins that very batch.
    postArtifactMessage("lavish:queuePrompt", {
      prompt: item,
      ...(options.commitId ? { commit_id: options.commitId } : {}),
    });
  }

  // `endSession` asks the chrome to send the queue and end the review as one request, so the
  // answer can never land without the end or the end without the answer.
  function sendQueuedPrompts(endSession = false) {
    postArtifactMessage("lavish:sendQueuedPrompts", endSession === true ? { endSession: true } : {});
  }

  function endSession() {
    postArtifactMessage("lavish:endSession");
  }

  function snapshot() {
    const lines = [];

    function walk(el, depth) {
      if (!(el instanceof Element) || depth > 6 || isLavishUi(el)) return;

      const c = context(el);
      const name = c.text ? ' "' + c.text.slice(0, 80).replace(/"/g, "'") + '"' : "";
      lines.push("  ".repeat(depth) + "uid=" + c.uid + " " + c.tag + name);
      for (const child of el.children) walk(child, depth + 1);
    }

    walk(document.body, 0);
    return lines.join("\n");
  }

  // How long a page waits for a font that is on time before it is shown with its fallback.
  const readyToShowFontWaitMs = 100;
  const layoutAuditSettleMs = 180;
  const layoutAuditMaxWaitMs = 2000;
  const layoutAuditAnimationMaxWaitMs = 4000;
  const layoutAuditStableSampleMs = 120;
  let layoutAuditTimer = 0;
  let layoutAuditRun = 0;
  let lastLayoutAuditSignature = null;
  let layoutAuditPublishRequested = false;
  let layoutAuditPassSequence = 0;

  function toPixelNumber(value) {
    const parsed = Number.parseFloat(String(value || "0"));
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function roundedOverflowPx(value) {
    return Math.round(Math.max(0, value) * 10) / 10;
  }

  function elementText(el) {
    return String(el?.innerText || el?.textContent || "")
      .trim()
      .replace(/\s+/g, " ");
  }

  function directText(el) {
    return [...(el?.childNodes || [])]
      .filter((node) => node.nodeType === 3)
      .map((node) => String(node.textContent || ""))
      .join(" ")
      .trim()
      .replace(/\s+/g, " ");
  }

  function isRequiredControl(el) {
    if (!el?.matches?.("button,input,select,textarea,a[href],summary,[data-lavish-action],[role]")) return false;
    if (el.matches("input[type='hidden'],[disabled],[aria-disabled='true']")) return false;
    if (!el.hasAttribute("role")) return true;
    return new Set(["button", "link", "checkbox", "radio", "switch", "textbox", "combobox"]).has(
      String(el.getAttribute("role") || "").toLowerCase(),
    );
  }

  function isSemanticTextBoundary(el) {
    return Boolean(
      el?.matches?.(
        "p,h1,h2,h3,h4,h5,h6,button,label,a[href],li,dt,dd,th,td,legend,figcaption,summary,[role='button'],[role='link'],[role='alert'],[role='status']",
      ),
    );
  }

  function hasSemanticTextBoundaryAncestor(el) {
    let node = el?.parentElement;
    while (node && node !== document.body && node !== document.documentElement) {
      if (isSemanticTextBoundary(node)) return true;
      node = node.parentElement;
    }
    return false;
  }

  function auditedText(el) {
    return isSemanticTextBoundary(el) ? elementText(el) : directText(el);
  }

  function rectArea(rect) {
    return Math.max(0, rect.width) * Math.max(0, rect.height);
  }

  function isVisibleForLayoutAudit(el, rect = el.getBoundingClientRect()) {
    if (!el || isLavishUi(el) || rect.width <= 0 || rect.height <= 0) return false;
    let node = el;
    while (node && node.nodeType === 1) {
      const style = getComputedStyle(node);
      const opacity = Number.parseFloat(style.opacity || "1");
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        style.contentVisibility === "hidden" ||
        (Number.isFinite(opacity) && opacity <= 0.01)
      ) {
        return false;
      }
      node = node.parentElement;
    }
    return true;
  }

  function isIntentionalHorizontalScroller(el) {
    if (!el || el === document.body || el === document.documentElement) return false;
    const overflowX = getComputedStyle(el).overflowX;
    return overflowX === "auto" || overflowX === "scroll";
  }

  function isIntentionalVerticalScroller(el) {
    if (!el || el === document.body || el === document.documentElement) return false;
    const overflowY = getComputedStyle(el).overflowY;
    return overflowY === "auto" || overflowY === "scroll";
  }

  function hasIntentionalHorizontalScrollerAncestor(el) {
    let node = el;
    while (node && node.nodeType === 1 && node !== document.body && node !== document.documentElement) {
      if (isIntentionalHorizontalScroller(node)) return true;
      node = node.parentElement;
    }
    return false;
  }

  function hasReachableVerticalScrollerAncestor(el) {
    let node = el?.parentElement;
    while (node && node !== document.body && node !== document.documentElement) {
      if (isIntentionalVerticalScroller(node)) {
        const rect = node.getBoundingClientRect();
        if (rect.bottom > 0 && rect.top < (window.innerHeight || 0)) return true;
      }
      node = node.parentElement;
    }
    return false;
  }

  function rootVerticalScrollLocked() {
    const values = [document.documentElement, document.body]
      .filter(Boolean)
      .map((node) => getComputedStyle(node).overflowY);
    return values.some((value) => value === "hidden" || value === "clip");
  }

  function paddingBoxRect(el) {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return {
      left: rect.left + toPixelNumber(style.borderLeftWidth),
      right: rect.right - toPixelNumber(style.borderRightWidth),
      top: rect.top + toPixelNumber(style.borderTopWidth),
      bottom: rect.bottom - toPixelNumber(style.borderBottomWidth),
    };
  }

  function textNodesForAudit(el) {
    const descendants = isSemanticTextBoundary(el);
    const nodes = [];
    const pending = [...(el?.childNodes || [])];
    while (pending.length > 0) {
      const node = pending.shift();
      if (!node) continue;
      if (node.nodeType === 3) {
        if (String(node.textContent || "").trim()) nodes.push(node);
      } else if (descendants && node.nodeType === 1) {
        pending.unshift(...(node.childNodes || []));
      }
    }
    return nodes;
  }

  function textFragmentsForAudit(el) {
    const fragments = [];
    for (const textNode of textNodesForAudit(el)) {
      const range = document.createRange();
      range.selectNodeContents(textNode);
      fragments.push(...[...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0));
      range.detach?.();
    }
    return fragments;
  }

  function isIntentionalTextTruncation(style) {
    return style.textOverflow === "ellipsis" || Number.parseInt(style.webkitLineClamp || "0", 10) > 0;
  }

  function hasVisualMask(style) {
    const maskImage = String(style.maskImage || style.webkitMaskImage || "none").toLowerCase();
    const clipPath = String(style.clipPath || "none").toLowerCase();
    return (maskImage !== "none" && maskImage !== "") || (clipPath !== "none" && clipPath !== "");
  }

  function isRoundedOverflowMask(style) {
    const clips =
      style.overflowX === "hidden" ||
      style.overflowX === "clip" ||
      style.overflowY === "hidden" ||
      style.overflowY === "clip";
    if (!clips) return false;
    return [
      style.borderTopLeftRadius,
      style.borderTopRightRadius,
      style.borderBottomRightRadius,
      style.borderBottomLeftRadius,
    ].some((value) => toPixelNumber(value) > 0);
  }

  function isDiagramLayoutElement(el) {
    return Boolean(el?.closest?.(".mermaid,svg,[data-lavish-ui]"));
  }

  function hasVisualMaskAncestor(el) {
    let node = el;
    while (node && node.nodeType === 1) {
      const style = getComputedStyle(node);
      if (hasVisualMask(style) || isRoundedOverflowMask(style)) return true;
      node = node.parentElement;
    }
    return false;
  }

  function clippingBoundariesFor(el) {
    const boundaries = [];
    let node = el?.parentElement;
    while (node && node !== document.body && node !== document.documentElement) {
      const style = getComputedStyle(node);
      const axes = [];
      if (style.overflowX === "hidden" || style.overflowX === "clip") axes.push("horizontal");
      if (style.overflowY === "hidden" || style.overflowY === "clip") axes.push("vertical");
      if (axes.length > 0 && !hasVisualMask(style) && !isRoundedOverflowMask(style)) {
        boundaries.push({ el: node, box: paddingBoxRect(node), axes });
      }
      node = node.parentElement;
    }
    return boundaries;
  }

  function isStandardVisuallyHidden(el, style, rect) {
    const positioned = style.position === "absolute" || style.position === "fixed";
    const clipped = style.overflowX === "hidden" || style.overflowX === "clip";
    const legacyClip = String(style.clip || "").toLowerCase();
    const clipPath = String(style.clipPath || "").toLowerCase();
    const hasClip = legacyClip !== "auto" || (clipPath !== "none" && clipPath !== "");
    return positioned && clipped && rect.width <= 2 && rect.height <= 2 && (style.whiteSpace === "nowrap" || hasClip);
  }

  function hasStandardVisuallyHiddenAncestor(el) {
    let node = el;
    while (node && node.nodeType === 1) {
      const rect = node.getBoundingClientRect();
      if (isStandardVisuallyHidden(node, getComputedStyle(node), rect)) return true;
      node = node.parentElement;
    }
    return false;
  }

  function isExcludedLayoutAuditElement(el) {
    return isDiagramLayoutElement(el) || hasVisualMaskAncestor(el) || hasStandardVisuallyHiddenAncestor(el);
  }

  function collectLayoutAuditElements() {
    return [...(document.body?.querySelectorAll("*") || [])]
      .filter((el) => el instanceof Element && !isLavishUi(el))
      .slice(0, 800);
  }

  function pushLayoutFinding(findings, seen, finding) {
    if (finding.severity !== "error") return;
    const selectorValue = finding.selector || "";
    const axis = finding.axis === "vertical" ? "vertical" : "horizontal";
    const key = `${finding.kind}:${selectorValue}:${axis}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({
      selector: selectorValue,
      kind: String(finding.kind || "layout-failure"),
      axis,
      overflowPx: roundedOverflowPx(finding.overflowPx),
      viewportWidth: Math.round(Number(finding.viewportWidth) || window.innerWidth || 0),
      severity: "error",
    });
  }

  function auditSevereTextOverflow(el, viewportWidth, findings, seen, animationTargets, failedRoots) {
    if (el === document.body || el === document.documentElement) return;
    if (isExcludedLayoutAuditElement(el)) return;
    if (!auditedText(el)) return;
    if (!isSemanticTextBoundary(el) && hasSemanticTextBoundaryAncestor(el)) return;
    if (failedRoots.some((root) => root.contains(el))) return;
    if (isAnimationAssociatedWithElement(el, animationTargets)) return;

    const rect = el.getBoundingClientRect();
    if (!isVisibleForLayoutAudit(el, rect)) return;
    const style = getComputedStyle(el);
    const fragments = textFragmentsForAudit(el);
    let severe = classifySevereTextOverflow({
      fragments,
      box: paddingBoxRect(el),
      overflowX: style.overflowX,
      overflowY: style.overflowY,
      isTruncated: isIntentionalTextTruncation(style),
      isVisuallyHidden: false,
    });
    let failureRoot = el;
    for (const boundary of clippingBoundariesFor(el)) {
      const ancestorFailure = classifySevereTextOverflow({
        fragments,
        box: boundary.box,
        overflowX: boundary.axes.includes("horizontal") ? "hidden" : "auto",
        overflowY: boundary.axes.includes("vertical") ? "hidden" : "auto",
        isTruncated: isIntentionalTextTruncation(style),
        isVisuallyHidden: false,
      });
      if (ancestorFailure && (!severe || ancestorFailure.overflowPx > severe.overflowPx)) {
        severe = ancestorFailure;
        failureRoot = boundary.el;
      }
    }
    if (!severe) return;

    failedRoots.push(failureRoot);
    pushLayoutFinding(findings, seen, {
      selector: selector(failureRoot),
      kind: severe.kind,
      axis: severe.axis,
      overflowPx: severe.overflowPx,
      viewportWidth,
      severity: "error",
    });
  }

  function materiallyEscapesViewport(rect, viewportWidth, minOutsidePx) {
    return classifyMaterialRectEscape({
      rect,
      boundary: { left: 0, right: viewportWidth, top: 0, bottom: window.innerHeight || 0 },
      axes: ["horizontal"],
      minOutsidePx,
    });
  }

  function elementHasMaterialViewportEscape(el, viewportWidth, animationTargets) {
    if (hasIntentionalHorizontalScrollerAncestor(el)) return false;
    if (isAnimationAssociatedWithElement(el, animationTargets)) return false;
    if (isExcludedLayoutAuditElement(el)) return false;
    if (!isSemanticTextBoundary(el) && hasSemanticTextBoundaryAncestor(el)) return false;

    const rect = el.getBoundingClientRect();
    if (!isVisibleForLayoutAudit(el, rect)) return false;
    const style = getComputedStyle(el);
    const positioned = style.position === "absolute" || style.position === "fixed" || style.position === "sticky";
    if (positioned && !isRequiredControl(el)) return false;
    if (isRequiredControl(el)) {
      return materiallyEscapesViewport(rect, viewportWidth, 4)?.side === "end";
    }
    if (!auditedText(el)) return false;
    const materialPx = Math.max(24, viewportWidth * 0.05);
    return textFragmentsForAudit(el).some(
      (fragment) => materiallyEscapesViewport(fragment, viewportWidth, materialPx)?.side === "end",
    );
  }

  function auditUnreachableLeftText(el, viewportWidth, findings, seen, animationTargets) {
    if (hasIntentionalHorizontalScrollerAncestor(el)) return;
    if (isAnimationAssociatedWithElement(el, animationTargets)) return;
    if (isExcludedLayoutAuditElement(el)) return;
    if (!isSemanticTextBoundary(el) && hasSemanticTextBoundaryAncestor(el)) return;
    if (!auditedText(el)) return;
    const rect = el.getBoundingClientRect();
    if (!isVisibleForLayoutAudit(el, rect)) return;
    const style = getComputedStyle(el);
    if (["absolute", "fixed", "sticky"].includes(style.position) && !isRequiredControl(el)) return;
    const materialPx = Math.max(24, viewportWidth * 0.05);
    let escape = null;
    for (const fragment of textFragmentsForAudit(el)) {
      const candidate = materiallyEscapesViewport(fragment, viewportWidth, materialPx);
      if (candidate?.side === "start" && (!escape || candidate.overflowPx > escape.overflowPx)) escape = candidate;
    }
    if (!escape) return;
    pushLayoutFinding(findings, seen, {
      selector: selector(el),
      kind: "viewport-unreachable-content",
      axis: "horizontal",
      overflowPx: escape.overflowPx,
      viewportWidth,
      severity: "error",
    });
  }

  function auditRequiredControlBounds(el, viewportWidth, findings, seen, animationTargets, failedRoots) {
    if (!isRequiredControl(el) || isExcludedLayoutAuditElement(el)) return;
    if (isAnimationAssociatedWithElement(el, animationTargets)) return;
    const rect = el.getBoundingClientRect();
    if (!isVisibleForLayoutAudit(el, rect)) return;

    let clipped = null;
    for (const boundary of clippingBoundariesFor(el)) {
      const escape = classifyMaterialRectEscape({ rect, boundary: boundary.box, axes: boundary.axes });
      if (escape && (!clipped || escape.overflowPx > clipped.escape.overflowPx)) clipped = { boundary, escape };
    }
    if (clipped && !failedRoots.some((root) => root === clipped.boundary.el || root.contains(clipped.boundary.el))) {
      failedRoots.push(clipped.boundary.el);
      pushLayoutFinding(findings, seen, {
        selector: selector(clipped.boundary.el),
        kind: "clipped-control",
        axis: clipped.escape.axis,
        overflowPx: clipped.escape.overflowPx,
        viewportWidth,
        severity: "error",
      });
    }

    const horizontal = hasIntentionalHorizontalScrollerAncestor(el)
      ? null
      : materiallyEscapesViewport(rect, viewportWidth, 4);
    if (horizontal?.side === "start") {
      pushLayoutFinding(findings, seen, {
        selector: selector(el),
        kind: "viewport-unreachable-control",
        axis: "horizontal",
        overflowPx: horizontal.overflowPx,
        viewportWidth,
        severity: "error",
      });
    }

    const style = getComputedStyle(el);
    const fixedToViewport = style.position === "fixed" || style.position === "sticky";
    const lockedToViewport = rootVerticalScrollLocked() && !hasReachableVerticalScrollerAncestor(el);
    const scrollY = Number(window.scrollY || window.pageYOffset || 0);
    const verticalRect =
      fixedToViewport || lockedToViewport
        ? rect
        : {
            top: rect.top + scrollY,
            bottom: rect.bottom + scrollY,
            height: rect.height,
          };
    const verticalBoundary =
      fixedToViewport || lockedToViewport
        ? { top: 0, bottom: window.innerHeight || 0 }
        : { top: 0, bottom: document.documentElement.scrollHeight };
    const vertical = classifyMaterialRectEscape({
      rect: verticalRect,
      boundary: verticalBoundary,
      axes: ["vertical"],
    });
    if (vertical) {
      pushLayoutFinding(findings, seen, {
        selector: selector(el),
        kind: "viewport-unreachable-control",
        axis: "vertical",
        overflowPx: vertical.overflowPx,
        viewportWidth,
        severity: "error",
      });
    }
  }

  function backgroundIsOpaque(el) {
    const style = getComputedStyle(el);
    if (Number.parseFloat(style.opacity || "1") < 0.95) return false;
    const color = String(style.backgroundColor || "")
      .trim()
      .toLowerCase();
    if (!color || color === "transparent") return false;
    const rgba = color.match(/^rgba?\(([^)]+)\)$/);
    if (!rgba) return false;
    const parts = rgba[1].split(/[\s,/]+/).filter(Boolean);
    if (parts.length < 4) return true;
    const alpha = Number(parts[3]);
    return Number.isFinite(alpha) && alpha >= 0.95;
  }

  function effectiveOpacityTo(node, stopParent) {
    let opacity = 1;
    let current = node;
    while (current && current !== stopParent) {
      const value = Number.parseFloat(getComputedStyle(current).opacity || "1");
      if (Number.isFinite(value)) opacity *= value;
      current = current.parentElement;
    }
    return opacity;
  }

  function opaqueSiblingBlocker(el, point, animationTargets) {
    const top = document.elementFromPoint(point.x, point.y);
    if (!(top instanceof Element) || top === el || el.contains(top) || top.contains(el) || isLavishUi(top)) return null;

    const targetAncestors = [];
    let targetNode = el;
    while (targetNode && targetNode !== document.body && targetNode !== document.documentElement) {
      targetAncestors.push(targetNode);
      targetNode = targetNode.parentElement;
    }

    let node = top;
    let foundOpaqueSurface = false;
    while (node && node !== document.body && node !== document.documentElement) {
      if (isAnimationAssociatedWithElement(node, animationTargets)) return null;
      if (backgroundIsOpaque(node)) foundOpaqueSurface = true;
      const siblingOf = targetAncestors.find((target) => target.parentElement === node.parentElement);
      if (siblingOf && foundOpaqueSurface && effectiveOpacityTo(top, node.parentElement) >= 0.95) return node;
      node = node.parentElement;
    }
    return null;
  }

  function fragmentSamplePoints(fragment) {
    const xs = [0.2, 0.5, 0.8];
    const ys = [0.2, 0.5, 0.8];
    return xs.flatMap((xRatio) =>
      ys.map((yRatio) => ({
        x: fragment.left + fragment.width * xRatio,
        y: fragment.top + fragment.height * yRatio,
      })),
    );
  }

  function auditSevereTextOcclusion(elements, viewportWidth, findings, seen, animationTargets) {
    const candidates = elements
      .filter((el) => !isExcludedLayoutAuditElement(el))
      .filter((el) => {
        const text = auditedText(el);
        return text.length >= 8 || (text.length > 0 && isRequiredControl(el));
      })
      .filter((el) => isSemanticTextBoundary(el) || !hasSemanticTextBoundaryAncestor(el))
      .filter((el) => isVisibleForLayoutAudit(el))
      .filter((el) => getComputedStyle(el).position === "static")
      .filter((el) => !isAnimationAssociatedWithElement(el, animationTargets))
      .slice(0, 200);
    const failedRoots = [];

    for (const el of candidates) {
      if (failedRoots.some((root) => root.contains(el))) continue;
      const blockers = new Map();
      let totalSamples = 0;
      for (const fragment of textFragmentsForAudit(el)) {
        if (rectArea(fragment) < 16) continue;
        for (const point of fragmentSamplePoints(fragment)) {
          if (point.x < 0 || point.y < 0 || point.x > viewportWidth || point.y > window.innerHeight) continue;
          totalSamples += 1;
          const blocker = opaqueSiblingBlocker(el, point, animationTargets);
          if (blocker) blockers.set(blocker, (blockers.get(blocker) || 0) + 1);
        }
      }
      const occludedSamples = Math.max(0, ...blockers.values());
      if (!isNearTotalOcclusion({ occludedSamples, totalSamples })) continue;
      failedRoots.push(el);
      pushLayoutFinding(findings, seen, {
        selector: selector(el),
        kind: "overlapping-text",
        axis: "horizontal",
        overflowPx: 0,
        viewportWidth,
        severity: "error",
      });
    }
  }

  function auditLayout() {
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0;
    const findings = [];
    const seen = new Set();
    const elements = collectLayoutAuditElements();
    const animationTargets = activeAnimationTargets();
    const pageOverflowPx = document.documentElement.scrollWidth - viewportWidth;
    const escapedContent = elements.some((el) => elementHasMaterialViewportEscape(el, viewportWidth, animationTargets));
    if (isMaterialPageOverflow({ overflowPx: pageOverflowPx, viewportWidth, hasEscapedContent: escapedContent })) {
      pushLayoutFinding(findings, seen, {
        selector: "html",
        kind: "page-horizontal-overflow",
        axis: "horizontal",
        overflowPx: pageOverflowPx,
        viewportWidth,
        severity: "error",
      });
    }

    const failedClippingRoots = [];
    for (const el of elements) {
      auditRequiredControlBounds(el, viewportWidth, findings, seen, animationTargets, failedClippingRoots);
    }
    for (const el of elements) {
      auditUnreachableLeftText(el, viewportWidth, findings, seen, animationTargets);
    }
    for (const el of elements) {
      auditSevereTextOverflow(el, viewportWidth, findings, seen, animationTargets, failedClippingRoots);
    }
    auditSevereTextOcclusion(elements, viewportWidth, findings, seen, animationTargets);
    return findings;
  }

  function waitForDocumentFontsReady() {
    try {
      if (document.fonts?.ready) return document.fonts.ready.catch(() => {});
    } catch {
      // Ignore font readiness failures. The ResizeObserver settle below is still a safety net.
    }
    return Promise.resolve();
  }

  function waitForAnimationFrames(count) {
    return new Promise((resolve) => {
      function step(remaining) {
        if (remaining <= 0) {
          resolve();
          return;
        }
        const next = () => step(remaining - 1);
        if (window.requestAnimationFrame) {
          window.requestAnimationFrame(next);
        } else {
          window.setTimeout(next, 16);
        }
      }
      step(count);
    });
  }

  function waitForResizeObserverSettle() {
    return new Promise((resolve) => {
      let observer = null;
      let settleTimer = 0;
      let maxTimer = 0;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (settleTimer) window.clearTimeout(settleTimer);
        if (maxTimer) window.clearTimeout(maxTimer);
        if (observer) observer.disconnect();
        resolve();
      };
      const scheduleFinish = () => {
        if (settleTimer) window.clearTimeout(settleTimer);
        settleTimer = window.setTimeout(finish, layoutAuditSettleMs);
      };

      if (typeof ResizeObserver !== "undefined") {
        observer = new ResizeObserver(scheduleFinish);
        const observed = [document.documentElement, document.body, ...[...(document.body?.querySelectorAll("*") || [])]]
          .filter(Boolean)
          .slice(0, 800);
        for (const el of observed) observer.observe(el);
      }

      scheduleFinish();
      maxTimer = window.setTimeout(finish, layoutAuditMaxWaitMs);
    });
  }

  function waitForDomHydrationQuiescence() {
    return new Promise((resolve) => {
      if (typeof MutationObserver === "undefined" || !document.documentElement) {
        resolve(false);
        return;
      }
      let observer = null;
      let settleTimer = 0;
      let maxTimer = 0;
      let done = false;
      const finish = (quiescent) => {
        if (done) return;
        done = true;
        if (settleTimer) window.clearTimeout(settleTimer);
        if (maxTimer) window.clearTimeout(maxTimer);
        observer?.disconnect();
        resolve(quiescent);
      };
      const scheduleFinish = () => {
        if (settleTimer) window.clearTimeout(settleTimer);
        settleTimer = window.setTimeout(() => finish(true), layoutAuditSettleMs);
      };

      observer = new MutationObserver(scheduleFinish);
      observer.observe(document.documentElement, {
        attributes: true,
        characterData: true,
        childList: true,
        subtree: true,
      });
      scheduleFinish();
      maxTimer = window.setTimeout(() => finish(false), layoutAuditMaxWaitMs);
    });
  }

  function animationTarget(animation) {
    const target = /** @type {any} */ (animation.effect)?.target;
    if (target instanceof Element) return target;
    return target?.element instanceof Element ? target.element : null;
  }

  function activeDocumentAnimations() {
    if (typeof document.getAnimations !== "function") return [];
    return document
      .getAnimations()
      .filter((animation) => ["running", "pending"].includes(String(animation.playState)))
      .filter((animation) => !isLavishUi(animationTarget(animation)));
  }

  function activeAnimationTargets() {
    return activeDocumentAnimations().map(animationTarget).filter(Boolean);
  }

  function isAnimationAssociatedWithElement(el, targets) {
    return targets.some((target) => target === el || target.contains(el) || el.contains(target));
  }

  async function waitForFiniteAnimationsSettle() {
    const finite = activeDocumentAnimations().filter((animation) => {
      const endTime = Number(animation.effect?.getComputedTiming?.().endTime);
      return Number.isFinite(endTime);
    });
    // Infinite animations are allowed to continue while the audit reports stable findings that
    // are unrelated to their targets. Completeness only waits for finite animations to settle;
    // active animation targets are still used by the audit to suppress motion-associated noise.
    if (finite.length === 0) return true;

    let settled = false;
    await Promise.race([
      Promise.all(finite.map((animation) => animation.finished.catch(() => {}))).then(() => {
        settled = true;
      }),
      new Promise((resolve) => window.setTimeout(resolve, layoutAuditAnimationMaxWaitMs)),
    ]);
    if (!settled) {
      for (const animation of finite) {
        animation.finished.then(
          () => scheduleLayoutAudit(),
          () => scheduleLayoutAudit(),
        );
      }
    }
    return settled;
  }

  // A diagnostic pass reports its own completeness. An incomplete pass is uncertainty, never
  // evidence that a previously detected failure is gone - the inbox preserves prior warnings as
  // `unverified` instead of clearing them.
  function publishLayoutAudit(findings, complete, targetPresenceComplete = false) {
    const severe = findings.filter((finding) => finding?.severity === "error");
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0;
    const signature = JSON.stringify({ complete, targetPresenceComplete, viewportWidth, severe });
    if (!layoutAuditPublishRequested && signature === lastLayoutAuditSignature) return;
    layoutAuditPublishRequested = false;
    lastLayoutAuditSignature = signature;
    postArtifactMessage("lavish:layoutDiagnostics", {
      complete,
      artifact_revision: artifactRevision,
      artifact_pass_sequence: ++layoutAuditPassSequence,
      target_presence_complete: targetPresenceComplete === true,
      viewport_width: viewportWidth,
      findings: severe,
    });
  }

  async function runLayoutAudit(runId) {
    await waitForDocumentFontsReady();
    await waitForResizeObserverSettle();
    const animationsSettled = await waitForFiniteAnimationsSettle();
    await waitForAnimationFrames(2);
    if (runId !== layoutAuditRun) return;

    const first = auditLayout();
    await new Promise((resolve) => window.setTimeout(resolve, layoutAuditStableSampleMs));
    await waitForAnimationFrames(2);
    if (runId !== layoutAuditRun) return;
    const second = auditLayout();
    const domHydrationQuiescent = await waitForDomHydrationQuiescence();
    if (runId !== layoutAuditRun) return;
    const final = domHydrationQuiescent ? auditLayout() : second;
    const targetPresenceComplete = document.readyState === "complete" && domHydrationQuiescent;
    publishLayoutAudit(
      findStableLayoutFindings(domHydrationQuiescent ? second : first, final),
      animationsSettled && targetPresenceComplete,
      targetPresenceComplete,
    );
  }

  function scheduleLayoutAudit(publishRequested = false) {
    if (publishRequested) layoutAuditPublishRequested = true;
    if (layoutAuditTimer) window.clearTimeout(layoutAuditTimer);
    const runId = ++layoutAuditRun;
    layoutAuditTimer = window.setTimeout(() => {
      runLayoutAudit(runId).catch(() => {
        if (runId === layoutAuditRun) publishLayoutAudit([], false);
      });
    }, 50);
  }

  // The chrome keeps its curtain over this document until it says it can be shown. The SDK runs
  // once the document is parsed and styled, so only fonts remain: reading layout makes the
  // browser request the ones the page sets text in, a font that is on time is in before the first
  // look, and a late one swaps in on the shown page. Nothing here waits on an animation frame or
  // on the layout audit, which runs on the shown page: a frame behind the curtain gets about one
  // animation frame a second.
  function announceReadyToShow() {
    document.documentElement.getBoundingClientRect();
    Promise.race([
      waitForDocumentFontsReady(),
      new Promise((resolve) => window.setTimeout(resolve, readyToShowFontWaitMs)),
    ]).then(() => postArtifactMessage("lavish:readyToShow"));
  }

  function startLayoutAudit() {
    scheduleLayoutAudit();
    window.addEventListener("load", () => scheduleLayoutAudit(), { once: true });
    window.addEventListener("resize", () => scheduleLayoutAudit(), { passive: true });
    window.addEventListener("animationend", () => scheduleLayoutAudit(), { passive: true });
    window.addEventListener("transitionend", () => scheduleLayoutAudit(), { passive: true });
  }

  // The narrow fatal path. A local subresource the artifact declares but the server cannot serve
  // makes the review unusable rather than merely mislaid, so it bypasses the passive inbox. Only
  // same-document (relative or /artifact/-rooted) references count; a remote CDN outage is the
  // viewer's network, not a defect in the artifact.
  function reportLocalAssetFailure(event) {
    const el = event.target;
    if (!(el instanceof Element) || isLavishUi(el)) return;
    const tag = String(el.tagName || "").toLowerCase();
    if (!["img", "script", "link", "source", "video", "audio", "iframe"].includes(tag)) return;
    const raw = String(el.getAttribute("src") || el.getAttribute("href") || "");
    if (!raw) return;
    let resolved;
    try {
      resolved = new URL(raw, document.baseURI);
    } catch {
      return;
    }
    if (resolved.origin !== window.location.origin) return;
    postArtifactMessage("lavish:artifactAssetFailure", {
      detail: "<" + tag + "> could not load " + resolved.pathname,
    });
  }

  window.addEventListener("error", reportLocalAssetFailure, true);

  // ---------------------------------------------------------------------------
  // Review-context preservation. A live reload replaces this document wholesale, so anything the
  // user typed or answered inside it is lost unless the chrome replays it. Lavish only ever
  // replays state it owns: an open annotation card, and controls inside a `data-lavish-question`
  // scope (the documented Lavish input contract). Application-owned form state is left alone
  // because Lavish cannot tell an intentional reset from a preserved answer.
  // ---------------------------------------------------------------------------

  let activeCardContext = null;
  let reviewStateTimer = 0;
  let draftRestoreTimer = 0;
  const REVIEW_DRAFT_ANCHOR_SETTLE_MS = 1500;

  // A card the user opened ends the pending late restore for good, not just for the instant the
  // settle timer happens to fire: closing that card reports `card: null`, which retires the stored
  // draft, so a restore landing afterwards would put text the chrome no longer holds back on
  // screen and back into persistence over a card the user already dismissed.
  function cancelPendingDraftRestore() {
    if (!draftRestoreTimer) return;
    window.clearTimeout(draftRestoreTimer);
    draftRestoreTimer = 0;
  }

  function safeQuerySelector(selector) {
    try {
      return document.querySelector(String(selector || ""));
    } catch {
      return null;
    }
  }

  function lavishQuestionControls() {
    const entries = [];
    for (const scope of document.querySelectorAll("[data-lavish-question]")) {
      const question = String(scope.getAttribute("data-lavish-question") || "");
      const controls = [...scope.querySelectorAll("input,select,textarea")];
      controls.forEach((el, index) => {
        const control = /** @type {any} */ (el);
        const type = String(control.getAttribute("type") || control.type || "text").toLowerCase();
        if (["button", "submit", "reset", "file", "image", "password"].includes(type)) return;
        if (entries.length >= 200) return;
        entries.push({
          el: control,
          key: [
            question,
            String(control.getAttribute("name") || control.id || ""),
            type,
            String(control.getAttribute("value") || ""),
          ]
            .join("|")
            .slice(0, 300),
          index,
          question,
          type,
        });
      });
    }
    return entries;
  }

  function collectReviewState() {
    const card = shadow ? shadow.querySelector(".lavish-annotation-card") : null;
    const textarea = card ? card.querySelector("textarea") : null;
    const text = textarea ? String(textarea.value || "") : "";
    return {
      // A text-range card is anchored to a live Range, which a reload invalidates - restoring it
      // could point the annotation at different text, so only element cards come back.
      card:
        activeCardContext && activeCardContext.tag !== "text" && text.trim()
          ? { selector: String(activeCardContext.selector || ""), text: text.slice(0, 4000) }
          : null,
      choices: choiceCards.map((card) => ({
        id: card.question.id,
        selection: card.selection,
        written: card.written.slice(0, 4000),
        // The images a written answer carries have no file to keep, only what the server holds.
        images: card.box ? card.box.attachments.collectReady() : [],
        answered: card.answered,
        noteId: card.noteId,
      })),
      fields: lavishQuestionControls().map((entry) => ({
        key: entry.key,
        index: entry.index,
        question: entry.question,
        type: entry.type,
        value: String(entry.el.value === undefined || entry.el.value === null ? "" : entry.el.value).slice(0, 2000),
        checked: entry.type === "checkbox" || entry.type === "radio" ? Boolean(entry.el.checked) : null,
      })),
    };
  }

  function scheduleReviewStateReport() {
    if (reviewStateTimer) window.clearTimeout(reviewStateTimer);
    reviewStateTimer = window.setTimeout(() => {
      reviewStateTimer = 0;
      postArtifactMessage("lavish:reviewState", { state: collectReviewState() });
    }, 120);
  }

  function restoreReviewState(state) {
    if (!state || typeof state !== "object") return;
    for (const saved of Array.isArray(state.choices) ? state.choices : []) {
      const card = choiceCards.find((candidate) => candidate.question.id === String(saved?.id || ""));
      if (!card || card.answered) continue;
      card.selection = typeof saved.selection === "string" ? saved.selection.slice(0, 400) : "";
      card.written = typeof saved.written === "string" ? saved.written.slice(0, 4000) : "";
      // The chrome's notes outlive this document, so an answer given before the reload is still
      // there under its note's id: the card follows that note again and adds nothing to the notes.
      if (typeof saved.noteId === "string" && saved.noteId.length <= 64) card.noteId = saved.noteId;
      card.restoredImages = (Array.isArray(saved.images) ? saved.images : [])
        .filter((image) => image && typeof image.id === "string" && image.id.length <= 128)
        .map((image) => ({ id: image.id, name: String(image.name || "image").slice(0, 200) }));
      if (card.noteId) {
        card.pending = choiceAnswer(card.question, card.selection, card.written);
        card.pendingImages = card.pending ? card.restoredImages.map((image) => image.id).join("\n") : "";
      }
      // An answer already sent stays sent: restoring never sends it again.
      if (typeof saved.answered === "string" && saved.answered) {
        card.answered = saved.answered.slice(0, 4000);
        card.status = "restored";
      }
      card.render();
    }
    const fields = Array.isArray(state.fields) ? state.fields : [];
    if (fields.length) {
      const entries = lavishQuestionControls();
      for (const field of fields) {
        const match =
          entries.find((entry) => entry.key === field.key) ||
          entries.find((entry) => entry.question === field.question && entry.index === field.index);
        if (!match) continue;
        // No synthetic change/input events: the artifact's own handlers queue prompts, and
        // replaying them would silently re-queue answers the user already sent.
        if (field.checked === null) match.el.value = String(field.value ?? "");
        else match.el.checked = Boolean(field.checked);
      }
    }
    const card = state.card;
    if (!card || !card.selector || !String(card.text || "").trim()) return;
    const target = safeQuerySelector(card.selector);
    if (!target) {
      // The load event says the document parsed, not that it finished rendering: a section this
      // page builds in script, or a Mermaid diagram, arrives later. Ask again once it has had
      // time to appear, and restore the card if it did. Only then is the anchor's absence an
      // answer worth reporting - the chrome cannot see into this document, and a draft it is
      // never told about is retried against every later load.
      cancelPendingDraftRestore();
      draftRestoreTimer = window.setTimeout(() => {
        draftRestoreTimer = 0;
        // The user may have opened a card of their own inside the settle window, and
        // `showAnnotationCard` closes whatever is open before it draws. Restoring over live
        // typing destroys text nothing has carried to the chrome yet, so a card on screen ends
        // this attempt: the draft is still stored, and the next load tries again.
        if (activeCardContext) return;
        const late = safeQuerySelector(card.selector);
        if (late) {
          showAnnotationCard(late, { restoreText: String(card.text) });
          return;
        }
        postArtifactMessage("lavish:reviewDraftUnrestorable", { selector: String(card.selector) });
      }, REVIEW_DRAFT_ANCHOR_SETTLE_MS);
      return;
    }
    showAnnotationCard(target, { restoreText: String(card.text) });
  }

  document.addEventListener("change", (event) => {
    const el = event.target;
    if (el instanceof Element && el.closest("[data-lavish-question]")) scheduleReviewStateReport();
  });
  document.addEventListener("input", (event) => {
    const el = event.target;
    if (el instanceof Element && el.closest("[data-lavish-question]")) scheduleReviewStateReport();
  });

  // A shadow root cannot declare a font face, so the board's three go in the page itself; the
  // fonts are fetched only once something Scrawl draws is set in them.
  function ensureBoardFonts() {
    if (document.getElementById("lavish-font-style")) return;
    const fonts = document.createElement("style");
    fonts.id = "lavish-font-style";
    fonts.textContent = board.fontFaces;
    (document.head || document.documentElement).appendChild(fonts);
  }

  function ensureShadow() {
    if (shadow) return shadow;

    const host = document.createElement("div");
    host.className = "lavish-annotation-root";
    host.setAttribute("data-lavish-ui", "annotation-root");
    document.documentElement.appendChild(host);

    shadow = host.attachShadow({ mode: "open" });
    ensureBoardFonts();
    const style = document.createElement("style");
    style.textContent =
      ":host{all:initial;position:fixed;z-index:2147483647;left:0;top:0}" +
      board.shadowCss +
      PAGE_BOX_CSS +
      `.lavish-text-highlight{position:fixed;pointer-events:none;border-radius:2px;background:rgba(16, 185, 129, 0.30);box-shadow:0 0 0 1px var(--accent-green)}.lavish-annotation-card.comment-overlay.floating{position:fixed;width:min(460px,calc(100vw - 24px))}.comment-mark.lavish-pin{position:fixed;opacity:1;pointer-events:none}.lavish-reveal-marker{position:fixed;pointer-events:none;border-radius:4px;box-shadow:var(--selected-glow);animation:lavish-reveal-pulse 2.4s ease-out forwards}@keyframes lavish-reveal-pulse{0%{opacity:0}12%{opacity:1}70%{opacity:1}100%{opacity:0}}`;
    shadow.appendChild(style);
    window.addEventListener("pagehide", watchBoardTips(shadow), { once: true });
    return shadow;
  }

  // Closing leaves nothing of the card on the page: not its box, its outline, its pin or what it
  // had selected.
  function closeCard() {
    if (cardBox) {
      cardBox.destroy();
      cardBox = null;
    }
    activeCardContext = null;
    activeCard = null;
    if (shadow) {
      for (const el of [...shadow.querySelectorAll(".lavish-annotation-card")]) el.remove();
    }
    annotated = null;
    hidePin();
    clearHighlight(hovered);
    clearHighlight(selected);
    hovered = null;
    clearTextHighlight();
    selected = null;
    scheduleReviewStateReport();
    reportSelection();
  }

  // What an answer's delivery reads as on its closed question: the board's marks, one check while
  // it is on its way and two once delivered. An answer that drops back to the notes after it was
  // being sent did not get through, and says so.
  function noteMark(answer) {
    if (answer.status === "delivered") return { tone: " succeeded", icon: CHECK_DOUBLE_ICON, label: "Delivered" };
    if (answer.status === "restored") return { tone: "", icon: CHECK_ICON, label: "Sent" };
    if (answer.status === "queued" && answer.sawSending) {
      return {
        tone: " uncertain",
        icon: WARNING_ICON,
        label: "Not sent",
        trouble: "Not sent. It is still in your notes: Send to Agent tries again.",
      };
    }
    return { tone: "", icon: CHECK_ICON, label: "Sending" };
  }

  // What the chrome says of a question's answer, which is the one note the page follows.
  function updateNoteStatus(noteId, status) {
    const answered = choiceCards.find((card) => card.noteId && card.noteId === String(noteId || ""));
    if (answered) answered.follow(status);
  }

  function showAnnotationCard(target, options = {}) {
    cancelPendingDraftRestore();
    const root = ensureShadow();
    closeCard();

    const c = options.context || context(target, { table: true });
    activeCardContext = c;
    let anchor = target;
    if (options.range) {
      highlightTextRange(options.range);
      annotated = options.range;
    } else {
      anchor = annotationTargetEl(target);
      selected = anchor;
      highlightElement(selected);
      annotated = selected;
    }

    const rect = options.range ? options.range.getBoundingClientRect() : anchor.getBoundingClientRect();
    const card = document.createElement("div");
    card.className = "lavish-annotation-card comment-overlay floating";
    const nodeLabel = c.tag === "mermaid-node" ? c.target?.label || c.text || "" : "";
    const isTableCell = c.target?.type === "table-cell";
    // The annotation targets the element that was clicked, which inside a table cell is often a
    // nested badge or code span. Say "cell" only when the cell itself was clicked; otherwise name
    // the clicked element and place it at the cell's coordinates. An unlabelled table names
    // nothing, so it falls back to the plain element heading rather than a dangling "cell: ".
    const isCellItself = isTableCell && (c.tag === "td" || c.tag === "th");
    const tableLabel = isTableCell ? [c.target?.rowLabel, c.target?.columnLabel].filter(Boolean).join(" → ") : "";
    const heading =
      c.tag === "text"
        ? "Annotate text"
        : tableLabel
          ? isCellItself
            ? "Annotate cell: " + escapeAnnotationText(tableLabel)
            : "Annotate &lt;" + c.tag + "&gt; in " + escapeAnnotationText(tableLabel)
          : c.tag === "mermaid-node"
            ? "Annotate node" + (nodeLabel ? ": " + escapeAnnotationText(nodeLabel) : "")
            : "Annotate &lt;" + c.tag + "&gt;";
    const draftKey = [c.selector, c.tag, c.target && c.target.text ? c.target.text : ""].join("\n");
    const placeholder =
      c.tag === "text"
        ? "Tell the agent what to change about this text..."
        : isCellItself
          ? "Tell the agent what to change about this table cell..."
          : c.tag === "mermaid-node"
            ? "Tell the agent what to change about this diagram node..."
            : "Tell the agent what to change about this element...";
    card.innerHTML =
      '<header><strong class="lavish-heading">' +
      heading +
      '</strong></header><div class="lavish-box"></div>' +
      '<footer><span class="muted lavish-hint" role="status">Enter adds it to your notes &middot; Shift+Enter new line &middot; Esc cancels' +
      '</span><button class="icon-button send lavish-add" type="button" aria-label="Add to your notes" data-tip="Add to your notes. Send to Agent sends them all" data-tip-align="end">' +
      PLUS_ICON +
      '</button><button class="icon-button lavish-cancel" type="button" aria-label="Cancel" data-tip="Cancel" data-tip-align="end">' +
      CLOSE_ICON +
      "</button></footer>";
    root.appendChild(card);

    // Clamp the card fully inside the viewport. Called again whenever its height
    // changes (attachment chip rows are added/removed) so a grown card never pushes
    // its Queue/Cancel buttons off the bottom of the frame (W3). The anchor `rect` is
    // captured once; only the card's own measured size varies between calls.
    function positionCard() {
      const left = Math.min(Math.max(12, rect.left), window.innerWidth - card.offsetWidth - 12);
      const top = Math.min(Math.max(12, rect.bottom + 8), window.innerHeight - card.offsetHeight - 12);
      card.style.left = left + "px";
      card.style.top = top + "px";
    }
    positionCard();

    const cancelButton = /** @type {HTMLButtonElement} */ (card.querySelector(".lavish-cancel"));
    const addButton = /** @type {HTMLButtonElement} */ (card.querySelector(".lavish-add"));
    const attachNotice = /** @type {HTMLElement} */ (card.querySelector(".lavish-hint"));

    // The card has one notice line, shared by the neutral keyboard hint and by
    // attachment problems (the count cap, a stalled upload, a failed one). A rejected
    // drop is an error, so it must not inherit the hint's passive gray - it renders in
    // the error color until cleared, and clearing restores the hint rather than
    // leaving stale red text behind.
    const defaultHintHtml = attachNotice.innerHTML;
    const notify = (message, isProblem = true) => {
      if (message) {
        attachNotice.textContent = message;
        attachNotice.classList.toggle("lavish-hint-alert", isProblem);
      } else {
        attachNotice.innerHTML = defaultHintHtml;
        attachNotice.classList.remove("lavish-hint-alert");
      }
    };
    // Unsent annotation text is review context Lavish owns, so it is reported to the chrome and
    // replayed after a live reload.
    cardBox = mountMessageBox(/** @type {HTMLElement} */ (card.querySelector(".lavish-box")), {
      id: "lavishCard",
      placeholder,
      dropZone: card,
      notify,
      onLayout: positionCard,
      onChange: scheduleReviewStateReport,
    });
    const { textarea, attachments } = cardBox;
    // The open card is the box he is in.
    takeVoice(cardBox.voice);

    // Try to add the card to the notes. Returns false only when it is held back. Gates on any
    // still-uploading attachment (R2.4): adding it then would silently drop it, so we
    // keep the card open and tell the user to wait instead. Also gates on any errored
    // attachment (W2): collectReady drops errors and closeCard tears down the card, so
    // adding it would discard the failed image and its retry/remove UI - keep the card
    // open so the user can retry or explicitly remove it first.
    function tryQueue(commitId = "") {
      if (attachments.hasPending() || attachments.hasErrors()) {
        attachments.setQueueBlocked(true);
        return false;
      }
      attachments.setQueueBlocked(false);
      const prompt = textarea.value.trim();
      const readyAttachments = attachments.collectReady();
      // Allow an image-only annotation (the element/target still identifies what it
      // refers to), but never queue an empty card.
      if (!prompt && !readyAttachments.length) {
        closeCard();
        return true;
      }
      queuePrompt(prompt, { ...c, queueKey: "", attachments: readyAttachments, commitId });
      cancelledDrafts.delete(draftKey);
      // The note is in his notes, where the Conversation panel shows it, so the card goes and
      // leaves nothing on the page (the Overlord, 2026-11-11).
      closeCard();
      return true;
    }
    const isEmpty = () =>
      !textarea.value.trim() && !attachments.hasReady() && !attachments.hasPending() && !attachments.hasErrors();

    // Cancelling keeps the words for this element's next card, as the board keeps a cancelled
    // diff comment; nothing typed is thrown away by a stray Escape.
    function cancelCard() {
      if (textarea.value.trim()) cancelledDrafts.set(draftKey, textarea.value);
      else cancelledDrafts.delete(draftKey);
      closeCard();
    }

    cancelButton.onclick = cancelCard;
    addButton.onclick = () => tryQueue();
    textarea.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        // Enter adds the note to his notes; only Send to Agent or Send & End sends, all of them
        // together (the Overlord, 2026-10-18).
        tryQueue();
      } else if (event.key === "Escape" && !event.isComposing) {
        // An image has nowhere to be kept, so a card holding one stays open; excludes isComposing
        // since mid-IME text isn't in textarea.value yet.
        if (attachments.hasPending() || attachments.hasErrors() || attachments.hasReady()) return;
        event.preventDefault();
        cancelCard();
      }
    });
    const restoreText = typeof options.restoreText === "string" ? options.restoreText : cancelledDrafts.get(draftKey);
    if (typeof restoreText === "string") {
      textarea.value = restoreText;
      // Re-report immediately so restored text survives a second reload too, rather than only
      // living until the next keystroke.
      scheduleReviewStateReport();
    }
    activeCard = {
      // A held-back card keeps its words and says why on itself; an empty one has nothing to add.
      commit: (commitId) => isEmpty() || tryQueue(commitId),
      cancel: cancelCard,
      isEmpty,
      holdsImage: () => attachments.hasPending() || attachments.hasErrors() || attachments.hasReady(),
    };
    reportSelection();
    setTimeout(() => textarea.focus(), 0);
  }

  // Dictated words land at the caret, as in the Conversation box, and are review context like typing.
  function insertDictatedText(textarea, text, selection = null, shouldFocus = true) {
    const next = insertDictation(
      textarea.value,
      selection?.start ?? textarea.selectionStart,
      selection?.end ?? textarea.selectionEnd,
      text,
    );
    textarea.value = next.value;
    if (shouldFocus) textarea.focus();
    textarea.setSelectionRange(next.caret, next.caret);
    if (selection) selection.start = selection.end = next.caret;
    scheduleReviewStateReport();
  }

  function copyThroughChrome(text) {
    pendingCopy?.reject();
    return new Promise((resolve, reject) => {
      pendingCopy = { resolve, reject };
      postArtifactMessage("lavish:copyDictation", { text });
    });
  }

  // The recent dictations open above the box, or below it when the page has more room there, and
  // stop short of the page's edge, which clips them.
  function fitVoiceCard(voiceCard, field) {
    const box = field.getBoundingClientRect();
    const above = box.top - 16;
    const below = window.innerHeight - box.bottom - 16;
    voiceCard.classList.toggle("opens-below", below > above);
    voiceCard.style.maxHeight = Math.max(above, below) + "px";
  }

  // The chrome's word on dictation, drawn on the bubble of the box he is in. A problem says so
  // on that box.
  function setPageVoice(msg) {
    const problem = String(msg.problem || "");
    const previousPhase = pageVoice.phase;
    const previousProblem = pageVoice.problem;
    pageVoice = {
      supported: msg.supported === true,
      secure: msg.secure !== false,
      listening: msg.listening === true,
      phase: String(msg.phase || "idle"),
      mode: String(msg.mode || "hold"),
      disabled: msg.disabled === true,
      problem,
      canCopy: msg.canCopy === true,
      dictations: (Array.isArray(msg.dictations) ? msg.dictations : []).map((dictation) => ({
        text: String(dictation?.text || ""),
        at: Number(dictation?.at) || 0,
      })),
    };
    if (activeVoice && (previousPhase !== pageVoice.phase || previousProblem !== problem)) {
      const hint = voiceStatus(pageVoice);
      activeVoice.notify(problem || hint, Boolean(problem));
    }
    renderVoiceBubbles();
  }

  function dataTransferHasFiles(dataTransfer) {
    if (!dataTransfer) return false;
    if ((dataTransfer.files || []).length) return true;
    for (const item of dataTransfer.items || []) {
      if (item.kind === "file") return true;
    }
    return (dataTransfer.types || []).includes?.("Files");
  }

  /** @type {Window & { lavish?: unknown }} */ (window).lavish = {
    queuePrompt,
    sendQueuedPrompts: () => sendQueuedPrompts(),
    endSession,
    getQueuedPrompts: () => [],
    setStatus: (message) => postArtifactMessage("lavish:status", { message: String(message) }),
    snapshot,
  };
  // A document that reloaded or navigated by itself is new to the chrome too: nothing in it is
  // selected yet.
  reportSelection();

  window.addEventListener("message", (event) => {
    // The chrome is the only legitimate sender. This listener is on `window`, so
    // without the source check the artifact could post to itself and drive the SDK.
    if (event.source !== parent) return;
    const msg = event.data || {};
    if (msg.type === "lavish:setAnnotationMode") setAnnotationMode(msg.enabled);
    if (msg.type === "lavish:attachmentResult") {
      if (!isTrustedAttachmentResult(event, { parentWindow: parent, nonce: ATTACHMENT_NONCE })) return;
      for (const attachments of attachmentControllers) {
        attachments.handleResult(msg.localId, msg.ok, msg.id, msg.error);
      }
    }
    if (msg.type === "lavish:requestSnapshot") {
      postArtifactMessage("lavish:snapshot", {
        snapshot: snapshot(),
        snapshot_request_id: typeof msg.snapshot_request_id === "string" ? msg.snapshot_request_id : "",
      });
    }
    if (msg.type === "lavish:restoreScroll") {
      window.scrollTo(Number(msg.x) || 0, Number(msg.y) || 0);
    }
    if (msg.type === "lavish:restoreReviewState") restoreReviewState(msg.state);
    if (msg.type === "lavish:noteStatus") updateNoteStatus(msg.noteId, msg.status);
    if (msg.type === "lavish:voiceState") setPageVoice(msg);
    if (msg.type === "lavish:voiceLevels" && Array.isArray(msg.levels)) activeVoice?.bubble.showLevels(msg.levels);
    if (
      msg.type === "lavish:dictated" &&
      activeVoice?.selection &&
      msg.voice_id === activeVoice.id &&
      Number.isSafeInteger(msg.capture_id) &&
      msg.capture_id > activeVoice.lastCaptureId
    ) {
      activeVoice.lastCaptureId = msg.capture_id;
      const selection = activeVoice.selection;
      insertDictatedText(activeVoice.textarea, String(msg.text || ""), selection, msg.focus !== false);
      activeVoice.onChange();
    }
    if (msg.type === "lavish:dictationCopied" && pendingCopy) {
      if (msg.ok === true) pendingCopy.resolve();
      else pendingCopy.reject();
      pendingCopy = null;
    }
    if (msg.type === "lavish:revealElement") revealElement(msg.selector);
    // A send takes the open card's unfinished words with it. postMessage is ordered, so the note
    // reaches the chrome before the answer that it is done. A written answer whose image is not
    // ready holds the send back as a card would, and says so on itself.
    if (msg.type === "lavish:commitDraft") {
      const commitId = String(msg.commit_id || "");
      const held = choiceCards.filter((card) => card.holdsUnreadyImage());
      for (const card of held) card.box?.attachments.setQueueBlocked(true);
      const committed = !held.length && (activeCard ? activeCard.commit(commitId) : true);
      postArtifactMessage("lavish:draftCommitted", { commit_id: commitId, committed });
    }
    if (msg.type === "lavish:clearSelection") {
      // A card holding an image stays open, as on Escape, because an image has nowhere to be kept:
      // the chrome is told again that it is still selected.
      if (activeCard?.holdsImage()) {
        reportedSelection = "";
        reportSelection();
      } else if (activeCard) activeCard.cancel();
      else closeCard();
    }
    // The chrome put a note from the Conversation box on what is selected here: an empty card
    // closes, as if the note had been written in it.
    if (msg.type === "lavish:selectionNoted" && activeCard?.isEmpty()) closeCard();
  });

  // Bring a warning's element into view and flash it. The marker is Lavish UI, so it is excluded
  // from the layout audit and never becomes a finding of its own.
  function revealElement(selector) {
    const target = selector === "html" ? document.documentElement : safeQuerySelector(selector);
    if (!(target instanceof Element)) return;
    target.scrollIntoView({ block: "center", inline: "center", behavior: "smooth" });
    const root = ensureShadow();
    for (const el of [...root.querySelectorAll(".lavish-reveal-marker")]) el.remove();
    const rect = target.getBoundingClientRect();
    const marker = document.createElement("div");
    marker.className = "lavish-reveal-marker";
    marker.style.left = rect.left + "px";
    marker.style.top = rect.top + "px";
    marker.style.width = Math.max(rect.width, 4) + "px";
    marker.style.height = Math.max(rect.height, 4) + "px";
    root.appendChild(marker);
    window.setTimeout(() => marker.remove(), 2400);
  }

  // Capture phase so the mode hotkey fires no matter where focus is inside the artifact -
  // including a checkbox, button, link, or the annotation-card textarea - without disturbing
  // normal typing. This SDK doesn't own the mode state; it asks the chrome to toggle the same
  // state the on-screen switch drives, via the same postMessage protocol as setAnnotationMode.
  document.addEventListener(
    "keydown",
    (event) => {
      if (!isModeToggleHotkeyEvent(event)) return;
      event.preventDefault();
      postArtifactMessage("lavish:toggleAnnotationMode");
    },
    true,
  );
  // Holding Ctrl+Shift+Space dictates into the open card, as it does into the Conversation box: the
  // chrome listens while the keys are held, so the page asks it to. Capture phase, so the held space
  // never reaches the card's text or a focused button.
  function handleDictationKey(event) {
    if (!activeVoice) return;
    const meaning = dictationKey(event);
    if (!meaning) return;
    if (meaning.swallow) event.preventDefault();
    if (meaning.action) requestDictation(meaning.action);
  }
  function requestDictation(action) {
    if (!activeVoice) return;
    if (action === "cancel") activeVoice.selection = null;
    if ((action === "start" || action === "toggle") && (pageVoice.phase === "idle" || !activeVoice.selection)) {
      activeVoice.selection = { start: activeVoice.textarea.selectionStart, end: activeVoice.textarea.selectionEnd };
    }
    postArtifactMessage("lavish:dictate", { action, voice_id: activeVoice.id });
  }
  document.addEventListener("keydown", handleDictationKey, true);
  document.addEventListener("keyup", handleDictationKey, true);
  // A page that loses focus may never see the held keys' release, so that stops listening.
  window.addEventListener("blur", () => {
    if (pageVoice.phase !== "requesting") requestDictation("cancel");
  });
  window.addEventListener("pagehide", () => requestDictation("cancel"));

  // Report scroll position to the chrome so it can be restored across hot reloads.
  // The iframe is sandboxed without same-origin, so the chrome can't read scrollY directly.
  let scrollFrame = 0;
  window.addEventListener(
    "scroll",
    () => {
      if (scrollFrame) return;
      scrollFrame = window.requestAnimationFrame(() => {
        scrollFrame = 0;
        const pinned = hovered || annotated;
        if (pinned && pin && !pin.hidden) placePin(pinned.getBoundingClientRect());
        postArtifactMessage("lavish:scroll", { x: window.scrollX, y: window.scrollY });
      });
    },
    { passive: true },
  );

  document.addEventListener(
    "mouseover",
    (event) => {
      if (
        !annotationMode ||
        isLavishUi(event.target) ||
        isLavishAction(event.target) ||
        isInteractiveControl(event.target)
      )
        return;
      const target = annotationTargetEl(event.target);
      if (target === selected) return;
      if (hovered && hovered !== selected) clearHighlight(hovered);
      hovered = target;
      highlightElement(hovered);
    },
    true,
  );

  document.addEventListener(
    "mouseout",
    () => {
      if (hovered && hovered !== selected) {
        clearHighlight(hovered);
        hovered = null;
        // The pin goes back to what is being annotated, or away.
        if (annotated) placePin(annotated.getBoundingClientRect());
        else hidePin();
      }
    },
    true,
  );

  document.addEventListener(
    "mouseup",
    (event) => {
      if (
        !annotationMode ||
        isLavishUi(event.target) ||
        isLavishAction(event.target) ||
        isInteractiveControl(event.target)
      )
        return;

      const c = textSelectionContext(document.getSelection());
      if (!c) return;

      ignoreNextClick = true;
      showAnnotationCard(c.element, { context: c, range: c.range });
    },
    true,
  );

  document.addEventListener(
    "click",
    (event) => {
      if (
        !annotationMode ||
        isLavishUi(event.target) ||
        isLavishAction(event.target) ||
        isInteractiveControl(event.target)
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      if (ignoreNextClick) {
        ignoreNextClick = false;
        return;
      }
      showAnnotationCard(event.target);
    },
    true,
  );

  // The page frame's scrollbars wear the editor's dark theme rather than the platform's white
  // (the Overlord, 2026-10-01). The rule has no specificity and comes first, so a page that styles
  // its own scrollbars keeps them, and it touches nothing else on the page.
  if (!document.getElementById("lavish-scrollbar-style")) {
    const scrollbars = document.createElement("style");
    scrollbars.id = "lavish-scrollbar-style";
    const thumb = board.scrollbarThumb;
    const track = board.scrollbarTrack;
    scrollbars.textContent =
      ":where(html){scrollbar-color:" +
      thumb +
      " " +
      track +
      "}:where(html) ::-webkit-scrollbar{width:10px;height:10px;background:" +
      track +
      "}:where(html) ::-webkit-scrollbar-thumb{background:" +
      thumb +
      ";border:2px solid " +
      track +
      ";border-radius:999px}:where(html) ::-webkit-scrollbar-corner{background:" +
      track +
      "}";
    const head = document.head || document.documentElement;
    head.insertBefore(scrollbars, head.firstChild);
  }
  setAnnotationMode(annotationMode);
  announceReadyToShow();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", startLayoutAudit, { once: true });
  } else {
    startLayoutAudit();
  }

  // Mermaid renders asynchronously (and can re-render on theme/resize), so we
  // enhance on load, again shortly after, and whenever the DOM adds new SVGs.
  enhanceMermaid();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", enhanceMermaid, { once: true });
  }
  const mermaidObserver = new MutationObserver(() => scheduleMermaidEnhance());
  mermaidObserver.observe(document.documentElement, { childList: true, subtree: true });

  // Report the agent-declared revision registry so the chrome can offer its
  // legend. Read-only: the SDK never marks up the page for it, because a
  // highlight painted here would make the served artifact differ from the file
  // opened without Lavish. The message is sent even when the artifact declares
  // nothing, so a reload that removed the registry clears a stale legend.
  function reportArtifactRevisions() {
    let payload = { revisions: [], marks: [] };
    try {
      payload = readArtifactRevisions(document);
    } catch {
      // A malformed registry costs the reader a legend, never the review.
    }
    postArtifactMessage("lavish:revisions", payload);
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", reportArtifactRevisions, { once: true });
  } else {
    reportArtifactRevisions();
  }

  // ---- The choices a page declares (src/page-choices.js) ----
  // Each declared question is drawn as the board's question card, where the declaration sits: a
  // plain radio list with the recommended option first and marked, Other for a written answer,
  // and two buttons: Send, which keeps the review open, and End, which sends and ends it, both
  // sending every note on the page. A pick joins those notes and sends nothing. The written answer
  // is the one message box, so it is dictated and takes images as any note does. A card keeps its
  // state here rather than in its controls, so a reload can restore it and a redraw never loses a
  // half-made pick.
  // A page that lays out the options as its own elements and marks them (`marked`, see
  // markedChoices) answers there instead: those elements are the radio group, and the card steps
  // aside for a bar right after them with Send, End and Other, so a pick and its Send sit together.
  function createChoiceCard(question, host, index, marked) {
    const form = document.createElement("form");
    form.className = marked ? "inline-answer" : "question-card";
    const choices = orderedChoices(question);
    const asker = escapeAnnotationText(question.asker || "This page");
    const head =
      '<p class="asker"><span class="goblin-avatar" aria-hidden="true"></span><span><strong>' +
      asker +
      '</strong> asks</span></p><div class="question-body">' +
      escapeAnnotationText(question.question) +
      "</div>" +
      (question.detail ? '<div class="question-detail">' + escapeAnnotationText(question.detail) + "</div>" : "");
    const optionHtml = (choice) =>
      '<span class="question-option"><span>' +
      escapeAnnotationText(choice.text) +
      "</span>" +
      (choice.recommended ? '<span class="recommendation">Recommended</span>' : "") +
      "</span>";

    function openHtml() {
      const disabled = choiceAnswer(question, card.selection, card.written) ? "" : " disabled";
      const radio = (value, selected) =>
        '<input type="radio" name="answer" value="' +
        escapeAnnotationText(value) +
        '"' +
        (selected ? " checked" : "") +
        ">";
      const written =
        '<div class="written-answer"' +
        (card.selection === "other" ? "" : " hidden") +
        '><div class="lavish-box"></div><p class="muted lavish-hint" role="status" hidden></p></div>';
      // Beside the page's own options, Other is a button that opens the written answer, since the
      // radio group is the page's.
      const other = marked
        ? '<button class="other-answer" type="button" aria-pressed="' +
          (card.selection === "other") +
          '">Other</button><span class="muted inline-hint"' +
          (card.selection ? " hidden" : "") +
          ">Pick an option above, then Send.</span>"
        : "";
      const actions =
        '<div class="card-actions"><button class="primary send-decision" type="submit"' +
        disabled +
        ">" +
        SEND_ICON +
        'Send</button><button class="end-decision" type="submit"' +
        disabled +
        ">" +
        EXIT_ICON +
        "End</button>" +
        other +
        '</div><p class="question-pending question-outcome delivery" role="status"' +
        (card.pending ? "" : " hidden") +
        ">" +
        CLOCK_ICON +
        "In your notes: Send or End sends them all</p>";
      if (marked) return written + actions;
      return (
        head +
        '<fieldset><legend class="sr-only">Choose your answer</legend>' +
        choices
          .map(
            (choice) =>
              '<label class="question-choice">' +
              radio("option:" + choice.value, card.selection === "option:" + choice.value) +
              optionHtml(choice) +
              "</label>",
          )
          .join("") +
        '<label class="question-choice">' +
        radio("other", card.selection === "other") +
        '<span class="question-option"><span>Other</span><small>Write your own answer.</small></span></label>' +
        written +
        "</fieldset>" +
        actions
      );
    }

    // A closed question shows what was chosen, not radios to choose again, and how its answer
    // travelled.
    function closedHtml() {
      const mark = noteMark(card);
      const written = !question.options.includes(card.answered);
      const outcome =
        '<p class="question-outcome delivery' +
        mark.tone +
        '" role="status">' +
        mark.icon +
        escapeAnnotationText(mark.trouble || mark.label) +
        "</p>";
      // The page's own options show what was chosen (paintMarks); a written answer shows here.
      if (marked)
        return (
          (written
            ? '<p class="inline-written"><strong>Other:</strong> ' + escapeAnnotationText(card.answered) + "</p>"
            : "") + outcome
        );
      return (
        head +
        '<fieldset disabled><legend class="sr-only">Your answer</legend>' +
        choices
          .map((choice) => {
            const chosen = choice.value === card.answered;
            return (
              '<label class="question-choice ' +
              (chosen ? "chosen" : "dimmed") +
              '"><span class="choice-mark">' +
              (chosen ? CHECK_ICON : "") +
              "</span>" +
              optionHtml(choice) +
              "</label>"
            );
          })
          .join("") +
        (written
          ? '<label class="question-choice chosen"><span class="choice-mark">' +
            CHECK_ICON +
            '</span><span class="question-option"><span>Other</span><small>' +
            escapeAnnotationText(card.answered) +
            "</small></span></label>"
          : "") +
        "</fieldset>" +
        outcome
      );
    }

    // The page's own options as the radio group: which one is picked (or, once answered, chosen),
    // which one Tab reaches, and, once answered, that none can be picked again.
    function paintMarks() {
      if (!marked) return;
      const shown = card.answered ? "option:" + card.answered : card.selection;
      const focusable = marked.items.find((item) => shown === "option:" + item.value) || marked.items[0];
      for (const item of marked.items) {
        item.el.setAttribute("aria-checked", String(shown === "option:" + item.value));
        item.el.tabIndex = item === focusable ? 0 : -1;
        if (card.answered) item.el.setAttribute("aria-disabled", "true");
        else item.el.removeAttribute("aria-disabled");
      }
    }

    const card = {
      question,
      form,
      selection: "",
      written: "",
      answered: "",
      // The answer waiting in the notes for a send, or "" when there is none, and the images
      // that note carries.
      pending: "",
      pendingImages: "",
      noteId: "",
      status: "queued",
      sawSending: false,
      // The written answer's message box, while the question is open.
      /** @type {ReturnType<typeof mountMessageBox> | null} */
      box: null,
      // The images an answer carried before a reload, put back on the box the next time it is drawn.
      /** @type {Array<{ id: string, name: string }>} */
      restoredImages: [],
      // Only a written answer takes its box's images, so a box hidden behind a picked option holds
      // nothing back.
      holdsUnreadyImage: () => card.selection === "other" && Boolean(card.box?.holdsUnreadyImage()),
      render() {
        if (card.box) {
          card.box.destroy();
          card.box = null;
        }
        form.innerHTML = card.answered ? closedHtml() : openHtml();
        if (!card.answered) mountWrittenAnswer();
        paintMarks();
      },
      // What the chrome says of the answer's note. Taken out of the notes before it went, the
      // question is open again; on its way, the card closes on what was chosen.
      follow(status) {
        if (status === "removed") {
          card.answered = "";
          card.pending = "";
          card.pendingImages = "";
          card.selection = "";
          card.status = "queued";
          card.sawSending = false;
          card.render();
          scheduleReviewStateReport();
          return;
        }
        if (status !== "queued" && status !== "sending" && status !== "delivered") return;
        if (status === "sending") card.sawSending = true;
        card.status = status;
        if (!card.answered && status !== "queued" && card.pending) {
          card.answered = card.pending;
          scheduleReviewStateReport();
        }
        // An open card is not redrawn under the reader's cursor.
        if (card.answered) card.render();
      },
    };

    // The written answer is drawn as the one message box. What it holds is his answer as he
    // gives it: his words and his images are in his notes from then on, and Enter adds no line.
    function mountWrittenAnswer() {
      const written = /** @type {HTMLElement} */ (form.querySelector(".written-answer"));
      const notice = /** @type {HTMLElement} */ (written.querySelector(".lavish-hint"));
      const box = mountMessageBox(/** @type {HTMLElement} */ (written.querySelector(".lavish-box")), {
        id: "lavishChoice" + index,
        placeholder: "Tell " + (question.asker || "This page") + " what you prefer...",
        dropZone: written,
        notify: (message, isProblem = true) => {
          notice.textContent = message;
          notice.hidden = !message;
          notice.classList.toggle("lavish-hint-alert", Boolean(message) && isProblem);
        },
        onChange: () => {
          if (card.answered) return;
          card.written = box.textarea.value;
          noteAnswer();
          syncControls();
          // The chrome is told when an image here is not ready, so a send waits for it.
          reportSelection();
          scheduleReviewStateReport();
        },
      });
      card.box = box;
      box.textarea.maxLength = 4000;
      box.textarea.value = card.written;
      if (card.restoredImages.length) box.attachments.seed(card.restoredImages);
      card.restoredImages = [];
      // A written answer on show is a box he is in, unless a card is: its microphone is live.
      if (card.selection === "other" && !activeVoice) {
        takeVoice(box.voice);
        reportSelection();
      }
      box.textarea.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
        // The answer is already in his notes: Enter finishes writing it and adds no line.
        event.preventDefault();
        box.textarea.blur();
      });
    }

    // A pick or a keystroke changes three things only, so the card is not redrawn under the
    // reader's cursor: whether the written answer shows, whether there is an answer to send, and
    // whether that answer is in the notes.
    function syncControls() {
      const written = /** @type {HTMLElement | null} */ (form.querySelector(".written-answer"));
      if (written) {
        written.hidden = card.selection !== "other";
        // A box hidden behind a picked option is not the box he is in any more.
        if (written.hidden && card.box) releaseVoice(card.box.voice);
      }
      const hasAnswer = Boolean(choiceAnswer(question, card.selection, card.written));
      for (const selector of [".send-decision", ".end-decision"]) {
        const button = /** @type {HTMLButtonElement | null} */ (form.querySelector(selector));
        if (button) button.disabled = !hasAnswer;
      }
      const pendingLine = /** @type {HTMLElement | null} */ (form.querySelector(".question-pending"));
      if (pendingLine) pendingLine.hidden = !card.pending;
      const other = form.querySelector(".other-answer");
      if (other) other.setAttribute("aria-pressed", String(card.selection === "other"));
      const hint = /** @type {HTMLElement | null} */ (form.querySelector(".inline-hint"));
      if (hint) hint.hidden = Boolean(card.selection);
      paintMarks();
    }

    // The answer is one of his notes from the moment he gives it, so any Send carries it with the
    // rest, and a new answer to the same question takes its place in the notes. The prompt is the
    // answer exactly, the option as the page declared it or the words he wrote, with nothing
    // appended: that text is what reaches whoever asked.
    // A written answer takes the images in its box with it. An option he picked is the page's own
    // words and carries none.
    function noteAnswer() {
      const answer = choiceAnswer(question, card.selection, card.written);
      const images = answer && card.selection === "other" && card.box ? card.box.attachments.collectReady() : [];
      const imagesKey = images.map((image) => image.id).join("\n");
      if (answer === card.pending && imagesKey === card.pendingImages) return;
      const queueKey = "choice:" + question.id;
      if (answer) {
        if (!card.noteId) {
          noteCounter += 1;
          card.noteId = NOTE_ID_PREFIX + noteCounter;
        }
        queuePrompt(answer, {
          element: host,
          tag: "choice",
          text: question.question,
          selector: "script[data-lavish-choices]",
          queueKey,
          noteId: card.noteId,
          attachments: images,
        });
      } else {
        postArtifactMessage("lavish:dropQueuedPrompt", { queueKey });
      }
      card.pending = answer;
      card.pendingImages = imagesKey;
    }

    function select(selection) {
      if (card.answered) return;
      card.selection = selection;
      noteAnswer();
      syncControls();
      // Whether the written answer's images hold a send back turns on what is picked.
      reportSelection();
      scheduleReviewStateReport();
      // Other puts him in its box, ready to write or dictate.
      if (card.selection === "other") card.box?.textarea.focus();
    }

    form.addEventListener("change", (event) => {
      const control = /** @type {HTMLInputElement | null} */ (event.target);
      if (!control || control.name !== "answer" || !control.checked) return;
      select(String(control.value));
    });
    if (marked) {
      // Other opens the written answer, and pressed again closes it with nothing picked.
      form.addEventListener("click", (event) => {
        if (!(event.target instanceof Element) || !event.target.closest(".other-answer")) return;
        select(card.selection === "other" ? "" : "other");
      });
      for (const item of marked.items) item.el.addEventListener("click", () => select("option:" + item.value));
      // A radio group's keys: Space and Enter pick the option in focus, and the arrows, Home and
      // End move to another and pick it.
      marked.group.addEventListener("keydown", (event) => {
        const at = marked.items.findIndex((item) => item.el === event.target);
        if (at < 0 || card.answered || event.altKey || event.ctrlKey || event.metaKey) return;
        const next =
          event.key === " " || event.key === "Enter" ? at : movedChoiceIndex(event.key, at, marked.items.length);
        if (next < 0) return;
        event.preventDefault();
        marked.items[next].el.focus();
        select("option:" + marked.items[next].value);
      });
    }
    // Send and End send every note, this answer with them; End ends the review in the same
    // request. An image that is not ready holds them back, as it holds a card.
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!card.pending || card.answered) return;
      if (card.holdsUnreadyImage()) {
        card.box?.attachments.setQueueBlocked(true);
        return;
      }
      const isEnd = Boolean(event.submitter) && event.submitter === form.querySelector(".end-decision");
      card.answered = card.pending;
      card.status = "queued";
      card.sawSending = false;
      sendQueuedPrompts(isEnd);
      card.render();
      scheduleReviewStateReport();
    });
    card.render();
    return card;
  }

  // The page's own elements that stand for a question's options, when it marks them: an element
  // `data-lavish-choices-for` the question's id, holding one `data-lavish-choice` element for each
  // option, named as declared. They become a radio group named by the question. A group that misses
  // an option, names one twice or names one the question does not offer is left as it is.
  function markedChoices(question) {
    const group = [...document.querySelectorAll("[data-lavish-choices-for]")].find(
      (el) => String(el.getAttribute("data-lavish-choices-for") || "").trim() === question.id,
    );
    if (!group || !group.parentElement) return null;
    const items = [...group.querySelectorAll("[data-lavish-choice]")].map((el) => ({
      el: /** @type {HTMLElement} */ (el),
      value: String(el.getAttribute("data-lavish-choice") || "").trim(),
    }));
    if (
      !marksEveryOption(
        question,
        items.map((item) => item.value),
      )
    )
      return null;
    group.setAttribute("role", "radiogroup");
    if (!group.hasAttribute("aria-label") && !group.hasAttribute("aria-labelledby")) {
      group.setAttribute("aria-label", question.question);
    }
    for (const item of items) item.el.setAttribute("role", "radio");
    return { group, items };
  }

  // How a marked option shows that it can be picked, that it is picked, and where the keyboard
  // is, over whatever the page drew it with.
  function styleMarkedChoices() {
    const style = document.createElement("style");
    style.setAttribute("data-lavish-ui", "choice-marks");
    style.textContent =
      "[data-lavish-choice][role=radio]{cursor:pointer;touch-action:manipulation;-webkit-tap-highlight-color:transparent}" +
      "[data-lavish-choice][role=radio]:focus{outline:none}" +
      "[data-lavish-choice][role=radio]:focus-visible{outline:2px solid " +
      board.accent +
      "!important;outline-offset:4px!important}" +
      "@media (hover:hover){[data-lavish-choice][role=radio]:not([aria-disabled=true]):hover{box-shadow:0 0 0 1px " +
      board.accent +
      "}}" +
      "[data-lavish-choice][role=radio][aria-checked=true]{box-shadow:0 0 0 3px " +
      board.accent +
      "!important}" +
      "[data-lavish-choice][role=radio][aria-disabled=true]{cursor:default}" +
      "[data-lavish-choice][role=radio][aria-disabled=true][aria-checked=false]{opacity:.5}";
    document.head.appendChild(style);
  }

  // A host for question cards, drawn in the board's look in its own shadow root, right after
  // `after`.
  function choicesHost(after, isInline) {
    const host = document.createElement("div");
    host.className = "lavish-choices-root";
    host.setAttribute("data-lavish-ui", "choices");
    /** @type {HTMLElement} */ (after.parentElement).insertBefore(host, after.nextSibling);
    const root = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent =
      ":host{all:initial}" +
      board.shadowCss +
      PAGE_BOX_CSS +
      ':host{display:block;background:none}.lavish-choices{display:grid;gap:16px;max-width:820px;margin:32px auto;padding:0 16px 32px}.lavish-choices .question-card{background:var(--glass-bg),var(--hero-surface)}.lavish-choices fieldset{display:grid;gap:12px;min-width:0;margin:0;padding:0;border:0}.lavish-choices .goblin-avatar{display:block;flex:none;width:48px;height:48px;background:url("/assets/goblin-app.png") center / contain no-repeat}.lavish-choices .question-detail{max-width:72ch;color:var(--muted);white-space:pre-line;overflow-wrap:anywhere}.lavish-choices .end-decision{display:inline-flex;align-items:center;gap:8px;padding-inline:22px;white-space:nowrap;color:var(--red)}.lavish-choices .end-decision:not(:disabled){border-color:var(--red)}.lavish-choices .end-decision .icon{width:20px;height:20px}' +
      ".lavish-choices.inline{max-width:none;margin:16px 0 0;padding:0}.inline-answer{display:grid;gap:12px;min-width:0}.inline-answer .card-actions{justify-content:flex-start}.inline-answer .other-answer[aria-pressed=true]{border-color:var(--accent-green)}.inline-answer .inline-hint{margin:0}.inline-answer .inline-written{margin:0;overflow-wrap:anywhere}";
    root.appendChild(style);
    window.addEventListener("pagehide", watchBoardTips(root), { once: true });
    const list = document.createElement("div");
    list.className = isInline ? "lavish-choices inline" : "lavish-choices";
    root.appendChild(list);
    return { host, list };
  }

  function renderPageChoices() {
    const declaration = document.querySelector("script[data-lavish-choices]");
    if (!declaration || !declaration.parentElement) return;
    const questions = parsePageChoices(declaration.textContent || "");
    if (!questions.length) return;
    ensureBoardFonts();
    /** @type {{ host: HTMLElement, list: HTMLElement } | null} */
    let cards = null;
    let isMarkStyled = false;
    for (const [index, question] of questions.entries()) {
      const marked = markedChoices(question);
      if (marked && !isMarkStyled) {
        styleMarkedChoices();
        isMarkStyled = true;
      }
      const { host, list } = marked ? choicesHost(marked.group, true) : (cards ||= choicesHost(declaration, false));
      const card = createChoiceCard(question, host, index, marked);
      choiceCards.push(card);
      list.appendChild(card.form);
    }
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", renderPageChoices, { once: true });
  } else {
    renderPageChoices();
  }
}
