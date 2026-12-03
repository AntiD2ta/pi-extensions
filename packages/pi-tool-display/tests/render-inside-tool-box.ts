import { Box, type Component } from "@earendil-works/pi-tui";

/** Renders a component in the padded box that holds tool output. The lines are Pi's own read-only render result. */
export function renderInsideToolBox(
	component: Component,
	width: number,
	background?: (text: string) => string,
): readonly string[] {
	const box = new Box(1, 1, background);
	box.addChild(component);
	return box.render(width);
}
