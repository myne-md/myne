// Lucide line-icons built via DOM for the editor attachment widgets
// (MYND-164 / 147 / 149). Never `innerHTML` (TB2) — every glyph is composed
// from `createElementNS` children. 1.5px stroke, 24×24 viewBox, matching the
// design pass ("Lucide 1.5px icons"). `stroke: currentColor` so each icon
// inherits its chip's text color (accent / neutral / muted / danger).

const SVG_NS = "http://www.w3.org/2000/svg";

/** A line-icon glyph name → its child SVG element strings (path `d` only). */
export type AttachmentIconName =
  | "image"
  | "image-off"
  | "file"
  | "file-warning"
  | "play"
  | "pause"
  | "circle-alert"
  // Menu glyphs (owner report, 2026-12-07: the attachment menu was a column of
  // bare words with no affordance next to any of them). One family, 1.5px
  // stroke, the same as the chip glyphs above.
  | "download"
  | "pencil"
  | "trash-2"
  | "folder-open"
  | "type";

function el(tag: string, attrs: Record<string, string>): SVGElement {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

/**
 * Build a 14×14 Lucide line-icon for an attachment chip. The size is fixed at
 * 14px so the glyph reads as a leading affordance next to 13px Inter text.
 */
export function makeAttachmentIcon(name: AttachmentIconName): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.5");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");

  switch (name) {
    case "image":
      svg.append(
        el("rect", { width: "18", height: "18", x: "3", y: "3", rx: "2", ry: "2" }),
        el("circle", { cx: "9", cy: "9", r: "2" }),
        el("path", { d: "m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" }),
      );
      break;
    case "image-off":
      // Lucide "image-off": a struck-through image frame for a deleted attachment.
      svg.append(
        el("line", { x1: "2", y1: "2", x2: "22", y2: "22" }),
        el("path", { d: "M10.41 10.41a2 2 0 1 1-2.83-2.83" }),
        el("line", { x1: "13.5", y1: "13.5", x2: "6", y2: "21" }),
        el("line", { x1: "18", y1: "12", x2: "21", y2: "15" }),
        el("path", { d: "M3.59 3.59A1.99 1.99 0 0 0 3 5v14a2 2 0 0 0 2 2h14c.55 0 1.052-.22 1.41-.59" }),
        el("path", { d: "M21 15V5a2 2 0 0 0-2-2H9" }),
      );
      break;
    case "file":
      // Lucide "file": a generic document, used for the PDF icon-fallback.
      svg.append(
        el("path", { d: "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" }),
        el("path", { d: "M14 2v4a2 2 0 0 0 2 2h4" }),
      );
      break;
    case "circle-alert":
      // Lucide "circle-alert": the design canon's Status glyph, drawn here for
      // the embed's unreadable-segment marker. Same shape the attachment toast
      // draws through `host/lib/icons.ts`.
      svg.append(
        el("circle", { cx: "12", cy: "12", r: "10" }),
        el("line", { x1: "12", y1: "8", x2: "12", y2: "12" }),
        el("line", { x1: "12", y1: "16", x2: "12.01", y2: "16" }),
      );
      break;
    case "file-warning":
      // Lucide "file-warning": a document with a warning glyph — broken reference.
      svg.append(
        el("path", { d: "M4 22h14a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v4" }),
        el("path", { d: "M14 2v4a2 2 0 0 0 2 2h4" }),
        el("path", { d: "M5 18v-2" }),
        el("path", { d: "M5 22h.01" }),
      );
      break;
    case "play":
      // Lucide "play": the audio-player play affordance (voice notes, MYND-259).
      svg.append(el("polygon", { points: "6 3 20 12 6 21" }));
      break;
    case "pause":
      // Lucide "pause": the audio-player pause affordance.
      svg.append(
        el("rect", { x: "14", y: "4", width: "4", height: "16", rx: "1" }),
        el("rect", { x: "6", y: "4", width: "4", height: "16", rx: "1" }),
      );
      break;
    case "download":
      // Lucide "download": export a copy of the attachment.
      svg.append(
        el("path", { d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" }),
        el("polyline", { points: "7 10 12 15 17 10" }),
        el("line", { x1: "12", y1: "15", x2: "12", y2: "3" }),
      );
      break;
    case "pencil":
      // Lucide "pencil": rename.
      svg.append(
        el("path", {
          d: "M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z",
        }),
      );
      break;
    case "trash-2":
      // Lucide "trash-2": the destructive removal.
      svg.append(
        el("path", { d: "M3 6h18" }),
        el("path", { d: "M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" }),
        el("path", { d: "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" }),
        el("line", { x1: "10", y1: "11", x2: "10", y2: "17" }),
        el("line", { x1: "14", y1: "11", x2: "14", y2: "17" }),
      );
      break;
    case "folder-open":
      // Lucide "folder-open": reveal in the library.
      svg.append(
        el("path", {
          d: "m6 14 1.45-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.55 6a2 2 0 0 1-1.94 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2",
        }),
      );
      break;
    case "type":
      // Lucide "type": the alt-text editor.
      svg.append(
        el("polyline", { points: "4 7 4 4 20 4 20 7" }),
        el("line", { x1: "9", y1: "20", x2: "15", y2: "20" }),
        el("line", { x1: "12", y1: "4", x2: "12", y2: "20" }),
      );
      break;
  }
  return svg;
}
