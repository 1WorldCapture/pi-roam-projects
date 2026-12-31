// How far an artifact may be drawn before the person opened it, by its kind. A document's and a board's view only show
// what is in them. A widget is a page with scripts of its own, whose view speaks for whoever has it open; what another
// plugin's kind does in its view isn't known here.

import { idOf, type ThingId } from "@earendil-works/pi-roam/v1";
import { WidgetKind } from "@earendil-works/pi-roam/v1/html-widgets";

const PLAIN: ReadonlySet<string> = new Set(["pi.markdown-documents.document", "pi.canvas.board"]);

/** `plain`: its own view may show at any time; `widget`: a picture of it may (`WidgetPicture`); `other`: its icon. */
export function drawnAs(kind: string): "plain" | "widget" | "other" {
	if (PLAIN.has(kind)) return "plain";
	return kind === WidgetKind.name ? "widget" : "other";
}

/** Widget `thing` as an id of its kind. */
export function widgetOf(thing: ThingId) {
	return idOf(WidgetKind, { thing, kind: WidgetKind.name });
}
