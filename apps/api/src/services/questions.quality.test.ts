import { describe, expect, it } from "vitest";
import { generateChallengeQuestions } from "./questions";
import type { Brand } from "../db/queries/brands";

function makeBrand(overrides: Partial<Brand> = {}): Brand {
  return {
    id: "brand-1",
    owner_user_id: "user-1",
    name: "BrandX",
    tagline: "Best product ever",
    usp: "Fast and reliable",
    brand_story: null,
    logo_url: null,
    primary_color: null,
    secondary_color: null,
    product_image_keys: ["img1.png", "img2.png"],
    question_template: null,
    created_at: new Date().toISOString(),
    deleted_at: null,
    ...overrides,
  };
}

const pool = Array.from({ length: 20 }).map((_, i) => ({
  name: `Brand${i}`,
  tagline: `Tagline ${i}`,
  usp: `USP ${i}`,
}));

function optionsOf(q: {
  option_a: string;
  option_b: string;
  option_c: string;
  option_d: string;
}): string[] {
  return [q.option_a, q.option_b, q.option_c, q.option_d];
}

function optionByLetter(
  q: Parameters<typeof optionsOf>[0] & { correct_option: string },
  letter: string
) {
  return optionsOf(q)["ABCD".indexOf(letter)];
}

describe("questions - distractor uniqueness", () => {
  it("never repeats an answer within a question when the pool has unique entries", () => {
    for (let run = 0; run < 100; run++) {
      for (const q of generateChallengeQuestions("c1", makeBrand(), pool)) {
        const options = optionsOf(q);
        expect(new Set(options).size).toBe(4);
      }
    }
  });

  it("excludes the brand's own name and tagline from the distractors", () => {
    const withSelf = [
      ...pool,
      { name: "BrandX", tagline: "Best product ever", usp: "Fast and reliable" },
    ];
    for (let run = 0; run < 50; run++) {
      for (const q of generateChallengeQuestions("c1", makeBrand(), withSelf)) {
        const matches = optionsOf(q).filter((o) => o === q.correct_answer);
        expect(matches).toHaveLength(1);
      }
    }
  });
});

describe("questions - difficulty across rounds", () => {
  it("keeps a fixed progression of question types per round", () => {
    for (let run = 0; run < 20; run++) {
      const types = generateChallengeQuestions("c1", makeBrand(), pool).map(
        (q) => q.question_type
      );
      expect(types).toEqual(["which_tagline", "which_brand", "which_product"]);
    }
  });

  it("spreads the correct answer across all four option positions", () => {
    const seen = new Set<string>();
    for (let run = 0; run < 300; run++) {
      for (const q of generateChallengeQuestions("c1", makeBrand(), pool)) {
        seen.add(q.correct_option);
      }
    }
    expect([...seen].sort()).toEqual(["A", "B", "C", "D"]);
  });
});

describe("questions - brand-specific generation", () => {
  it("uses the brand's own tagline, name and usp as the correct answers", () => {
    const brand = makeBrand({ name: "Acme", tagline: "Everything you need", usp: "Ships in a day" });
    const [r1, r2, r3] = generateChallengeQuestions("c1", brand, pool);

    expect(r1.correct_answer).toBe("Everything you need");
    expect(r2.correct_answer).toBe("Acme");
    expect(r2.question_text).toContain("Ships in a day");
    expect(r3.correct_answer).toBe("Acme");
  });

  it("skips the product round and falls back to a brand-name question without product images", () => {
    const questions = generateChallengeQuestions(
      "c1",
      makeBrand({ product_image_keys: [] }),
      pool
    );

    expect(questions).toHaveLength(3);
    expect(questions.map((q) => q.round)).toEqual([1, 2, 3]);
    expect(questions[2].question_type).toBe("which_brand");
    expect(questions[2].correct_answer).toBe("BrandX");
  });

  it("draws round 1 distractors from other brands' taglines", () => {
    const [r1] = generateChallengeQuestions("c1", makeBrand(), pool);
    const distractors = optionsOf(r1).filter((o) => o !== r1.correct_answer);
    for (const d of distractors) expect(d).toMatch(/^Tagline \d+$/);
  });
});

describe("questions - validity", () => {
  it("has exactly one option equal to the correct answer, and the letter points at it", () => {
    for (let run = 0; run < 100; run++) {
      for (const q of generateChallengeQuestions("c1", makeBrand(), pool)) {
        const matching = optionsOf(q).filter((o) => o === q.correct_answer);
        expect(matching).toHaveLength(1);
        expect(optionByLetter(q, q.correct_option)).toBe(q.correct_answer);
      }
    }
  });

  it("stays unambiguous when the distractor pool is too small and padded with fallbacks", () => {
    for (const q of generateChallengeQuestions("c1", makeBrand(), pool.slice(0, 1))) {
      expect(new Set(optionsOf(q)).size).toBe(4);
      expect(optionByLetter(q, q.correct_option)).toBe(q.correct_answer);
    }
  });
});
