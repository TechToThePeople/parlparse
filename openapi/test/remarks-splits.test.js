#!/usr/bin/env node
/* eslint-env node */
/**
 * The split-vote remarks, which are keyed by the item's title. A sitting that
 * splits the same item of two texts names the document in the title
 * ("§ 2 (B10-0174/2024)") — without the reference in the key, the second
 * document reads the first one's wording, which is what 2024-11-28 did.
 */

const { describe, it } = require("node:test");
const assert = require("node:assert");
const { readRemarks, remarkTitle, remarkKey } = require("../vot-xml");

/** One `<item>` of a `<remarkSplitVotes>` block, as xml2js shapes it. */
const item = (title, parts) => ({
  title: [title],
  parts: [
    {
      part: parts.map((v) => ({ partValue: [v] })),
    },
  ],
});

/** A `<vote>` node carrying only the split-vote remarks readRemarks reads. */
const voteWithSplits = (label, items) => ({
  remarks: [
    {
      remark: [
        {
          remarkSplitVotes: [
            {
              remarkSplitVote: [
                {
                  politicalGroups: [{ label: ["ECR:"] }],
                  items: [{ item: items }],
                },
              ],
            },
          ],
        },
      ],
    },
  ],
  // a voting of that block: the subject, and the rcv marker "1/RCV"
  votings: [
    {
      voting: [
        {
          label: [label],
          amendmentSubject: ["§ 2"],
          rcv: [{ value: ["1/RCV"] }],
        },
      ],
    },
  ],
});

describe("remarkTitle", () => {
  it("takes the document out of a qualified title", () => {
    assert.deepStrictEqual(remarkTitle("§ 2 (B10-0174/2024)"), {
      subject: "§ 2",
      ref: "B10-0174/2024",
    });
    assert.deepStrictEqual(remarkTitle("§ 2 (RC-B10-0173/2024)"), {
      subject: "§ 2",
      ref: "RC-B10-0173/2024",
    });
  });

  it("leaves a plain title alone", () => {
    assert.deepStrictEqual(remarkTitle("§ 17"), { subject: "§ 17", ref: null });
    assert.deepStrictEqual(remarkTitle("Recital E"), {
      subject: "recital e",
      ref: null,
    });
  });
});

describe("split parts of two documents in one sitting", () => {
  const vote = voteWithSplits("B10-0174/2024 – § 2/1", [
    item("§ 2 (RC-B10-0173/2024)", [
      "Text as a whole without the words: ‘X’",
      "X",
    ]),
    item("§ 2 (B10-0174/2024)", [
      "‘Welcomes the proposal;’",
      "considers the rest",
    ]),
  ]);

  it("keeps both, under different keys", () => {
    const { parts } = readRemarks(vote);
    assert.strictEqual(parts.size, 2);
    assert.deepStrictEqual(
      [...parts.keys()].sort(),
      ["§ 2|B10-0174/2024", "§ 2|RC-B10-0173/2024"].sort()
    );
  });

  it("each document reads its own text, not the first one's", () => {
    const { parts } = readRemarks(vote);
    assert.strictEqual(
      parts.get(remarkKey("§ 2", "B10-0174/2024")).get(1).text,
      "‘Welcomes the proposal;’"
    );
    assert.strictEqual(
      parts.get(remarkKey("§ 2", "RC-B10-0173/2024")).get(2).text,
      "X"
    );
    // no entry under the bare subject: a lookup that forgets the reference must
    // find nothing rather than the wrong document's wording
    assert.strictEqual(parts.get("§ 2"), undefined);
  });

  it("who asked is filed under the same key", () => {
    const { splits } = readRemarks(vote);
    assert.deepStrictEqual(
      [...splits.get(remarkKey("§ 2", "B10-0174/2024"))],
      ["ECR"]
    );
    assert.strictEqual(splits.get("§ 2"), undefined);
  });

  it("an unqualified title still answers to the bare subject", () => {
    const plain = voteWithSplits("B10-0001/2024 – § 17/1", [
      item("§ 17", ["first part", "second part"]),
    ]);
    const { parts } = readRemarks(plain);
    assert.strictEqual(parts.get("§ 17").get(2).text, "second part");
  });
});
