import { expect, test } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { JobsPanel, type JobsNavigation, type JobsPanelJob } from "../../../../src/ui/overlays/pickers/jobs-panel";
import { mountOverlay } from "../../../helpers/overlay-terminal";

test("job cancellation stays with the live root job, never a child, search text or replacement", () => {
	const refresh = signal(0);
	const cancelled: string[] = [];
	const root: JobsPanelJob = {
		id: "root-job",
		type: "bash",
		label: "example",
		status: "running",
		ownerId: "root",
		startTime: 1,
	};
	const child = { ...root, id: "child-job", label: "child", ownerId: "worker" };
	let running = [root, child];
	const term = mountOverlay(() =>
		JobsPanel({
			selected: child.id,
			refresh,
			source: {
				load: () => ({ running, recent: [], rootId: "root", agents: [{ id: "worker", parentId: "root" }] }),
				inspect: () => ({ pids: [] }),
				close() {},
				cancel: id => cancelled.push(id),
			},
		}),
	);
	try {
		term.type("x");
		term.type("/example");
		term.press("enter");
		expect(cancelled).toEqual([]);
		term.type("x");
		expect(cancelled).toEqual([root.id]);
		running = [{ ...root, startTime: 2 }];
		term.type("x");
		expect(cancelled).toEqual([root.id]);
		refresh.set(1);
		term.type("x");
		expect(cancelled).toEqual([root.id, root.id]);
	} finally {
		term.dispose();
	}
});

test("a filtered settled job keeps its output after eviction and restores the detached output pane", () => {
	const refresh = signal(0);
	const jobs = ["first", "target"].map((label, startTime): JobsPanelJob => ({
		id: label,
		label,
		startTime,
		status: "completed",
		type: "bash",
	}));
	let recent = jobs;
	let saved: JobsNavigation | undefined;
	const open = () =>
		mountOverlay(() =>
			JobsPanel({
				refresh,
				initial: saved,
				onLeave: state => {
					saved = state;
				},
				source: {
					load: () => ({ running: [], recent }),
					close() {},
					inspect: id =>
						recent.some(job => job.id === id)
							? { pids: [], output: Array.from({ length: 25 }, (_, i) => id + " line " + i).join("\n") }
							: undefined,
				},
			}),
		);
	const term = open();
	try {
		term.type("/target");
		term.press("enter");
		expect(term.screen().join("\n")).toContain("target line 24");
		recent = jobs.slice(0, 1);
		refresh.set(1);
		term.press("tab");
		term.press("home");
		expect(term.screen().join("\n")).toContain("target line 0");
	} finally {
		term.dispose();
	}
	expect(saved).toMatchObject({ selected: "target", outputFocus: true, outputTop: 0, search: { value: "target" } });
	recent = jobs;
	const reopened = open();
	try {
		expect(reopened.screen().join("\n")).toContain("target line 0");
	} finally {
		reopened.dispose();
	}
});
