// A widget as a picture: its newest version drawn in a frame that nothing listens to. The widget's own view carries
// what its script asks (a message, a change of its state) to the Pi in the name of the person who has it open. This
// frame has no such view around it: the script draws, and what it asks goes nowhere. Nor does the person count as
// having it open. A widget that waits for its saved state before it draws shows what it has without.

import type { SessionId, ThingId } from "@earendil-works/pi-roam/v1";
import { WidgetKind } from "@earendil-works/pi-roam/v1/html-widgets";
import { useAction, useMessages, useThing } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useState } from "react";
import { messages } from "../../messages.ts";
import styles from "../shared/projects.module.css";
import { widgetOf } from "./artifact-kinds.ts";

const NEWEST = ["newest"] as const;

/** How often one version's frame is loaded again (its address is good for one load) before the picture is given up. */
const LOADS_MAX = 4;

export function WidgetPicture({ session, thing }: { readonly session: SessionId; readonly thing: ThingId }) {
	const hold = useThing(WidgetKind, session, widgetOf(thing), NEWEST);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const version = held?.data.newest.version;
	return version === undefined ? null : <Frame key={version} read={held?.can.read} version={version} />;
}

type Read = Extract<
	ReturnType<typeof useThing<typeof WidgetKind, typeof NEWEST>>,
	{ readonly kind: "ready" }
>["held"]["can"]["read"];

function Frame({ read, version }: { readonly read: Read; readonly version: number }) {
	const { overlap } = useAction(read);
	const [load, setLoad] = useState(1);
	const [shown, setShown] = useState<{ readonly load: number; readonly url: string }>();
	useEffect(() => {
		if (read === undefined || load > LOADS_MAX) return;
		let current = true;
		void overlap((ctx) => read.frame({ version }, ctx)).then((answer) => {
			if (current && answer.kind === "done") setShown({ load, url: answer.value.url });
		});
		return () => {
			current = false;
		};
	}, [read, version, load, overlap]);
	if (shown === undefined || shown.load !== load) return null;
	return <Page key={shown.url} onAgain={() => setLoad(load + 1)} url={shown.url} />;
}

/** One load of the frame; `onAgain`: it loaded a second time (its pane moved), which finds its address used. */
function Page({ url, onAgain }: { readonly url: string; readonly onAgain: () => void }) {
	const { t } = useMessages(messages);
	const [loaded, setLoaded] = useState(false);
	return (
		<iframe
			className={styles.widgetPicture}
			data-projects-widget-picture=""
			onLoad={() => (loaded ? onAgain() : setLoaded(true))}
			referrerPolicy="no-referrer"
			// Scripts draw most widgets. No dialogs, no windows, and never the Pi's own origin.
			sandbox="allow-scripts"
			src={url}
			tabIndex={-1}
			title={t("widgetPicture")}
		/>
	);
}
