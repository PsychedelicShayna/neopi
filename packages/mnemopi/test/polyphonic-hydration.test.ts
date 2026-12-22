/**
 * Polyphonic hydration fetches candidates in rank-ordered batches and must select the
 * same rows as one lookup per candidate.
 */

import { describe, expect, it } from "bun:test";
import { BeamMemory } from "@oh-my-pi/pi-mnemopi/core/beam";
import { currentEmbeddingModel } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { PolyphonicRecallEngine } from "@oh-my-pi/pi-mnemopi/core/polyphonic-recall";

function seedMemory(beam: BeamMemory, id: string, content: string, embeddingJson: string): void {
	beam.db.run(
		"INSERT INTO working_memory (id, content, source, timestamp, session_id, importance) VALUES (?, ?, 'test', datetime('now'), ?, 0.5)",
		[id, content, beam.sessionId],
	);
	beam.db.run("INSERT OR REPLACE INTO memory_embeddings (memory_id, embedding_json, model) VALUES (?, ?, ?)", [
		id,
		embeddingJson,
		currentEmbeddingModel(),
	]);
}

describe("polyphonic batched hydration", () => {
	it("walks past near-duplicates across batch boundaries in rank order", () => {
		const beam = new BeamMemory({ sessionId: "hydrate", dbPath: ":memory:" });
		try {
			// Vector rank follows i. Ranks 0–7 share one text, so only rank 0 survives the
			// near-duplicate filter; with topK 3 the batches are ranks 0–2, 3–8 and 9+.
			for (let i = 0; i < 12; i++) {
				const content = i < 8 ? "alpha beta gamma delta" : `distinct memory number ${i} about topic${i}`;
				seedMemory(beam, `h${i}`, content, JSON.stringify([1, i * 0.05]));
			}
			// A live episodic row with the same id never shadows the working row.
			beam.db.run(
				"INSERT INTO episodic_memory (id, content, source, timestamp, importance) VALUES ('h8', 'episodic shadow', 'test', datetime('now'), 0.5)",
			);
			const engine = new PolyphonicRecallEngine({ db: beam.db, sessionId: beam.sessionId });
			const results = engine.recall("unrelated", [1, 0], 3);
			expect(results.map(result => result.id)).toEqual(["h0", "h8", "h9"]);
			expect(results[1]?.content).toBe("distinct memory number 8 about topic8");
			expect(results[1]?.tier_label).toBe("working");
		} finally {
			beam.close();
		}
	});
});
