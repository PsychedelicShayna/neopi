import { describe, expect, it, vi } from "bun:test";
import { PromptFollowUps } from "@oh-my-pi/pi-coding-agent/session/prompt-follow-ups";

describe("PromptFollowUps dispatch carry", () => {
	it("passes per-follow-up dispatch to the enqueue only on actual release", () => {
		const enqueue = vi.fn();
		const dispatch = { onPromptDispatched: vi.fn(), excludeFileMentions: ["Worker"] };
		const held = new PromptFollowUps(["ask @Worker"], enqueue, ["e1"], undefined, [dispatch]);
		held.release();
		held.release();
		expect(enqueue).toHaveBeenCalledTimes(1);
		expect(enqueue.mock.calls[0]?.[2]).toEqual([dispatch]);
	});

	it("never enqueues dispatch on hand-back and preserves plain follow-ups", () => {
		const enqueue = vi.fn();
		const plain = new PromptFollowUps(["plain follow-up"], enqueue);
		expect(plain.handBack()).toEqual(["plain follow-up"]);
		expect(enqueue).not.toHaveBeenCalled();
		plain.release();
		expect(enqueue).not.toHaveBeenCalled();
	});
});
