import { test } from "node:test"
import assert from "node:assert/strict"
import { commandOf, triageByRule, triage, INTENTS } from "../webhook/triage.js"

// No mocks, no model.
//
// What is tested here is the part that does not need a model: the rules that
// answer most events, and the promise that a classifier which is down changes
// nothing. `env.AI` is absent in every call below, which is exactly the state of
// a deployment without Workers AI — and the decision still has to be useful.

const repo = { default_branch: "main", full_name: "o/r" }

test("a command is read from the comment, ignoring code blocks", () => {
  assert.equal(commandOf("/bot review"), "review")
  assert.equal(commandOf("looks fine\n/bot explain the guard"), "explain")
  assert.equal(commandOf("```\n/bot review\n```"), null)
  assert.equal(commandOf("just a remark"), null)
})

test("a command names its own intent, so no model is needed", () => {
  const decision = triageByRule("issue_comment", {
    repository: repo,
    comment: { body: "/bot implement the fix", user: { type: "User" } },
  })
  assert.equal(decision.intent, INTENTS.implement)
})

// The distinction the classifier exists for: a review reads, an implement writes.
test("a read-only command is marked read-only", () => {
  const review = triageByRule("issue_comment", { comment: { body: "/bot explain math.py" } })
  assert.equal(review.intent, INTENTS.command)
  assert.equal(review.readOnly, true)

  const fix = triageByRule("issue_comment", { comment: { body: "/bot fix the guard" } })
  assert.equal(fix.readOnly, false)
})

test("a mention with no command falls back to its words", () => {
  const change = triageByRule("issue_comment", { comment: { body: "@opencode please add a guard" } })
  assert.equal(change.intent, INTENTS.implement)

  const question = triageByRule("issue_comment", { comment: { body: "@opencode why is this unsafe?" } })
  assert.equal(question.intent, INTENTS.answer)
})

// An ambiguous mention is left to the CLI rather than guessed: a wrong guess
// would write a branch nobody asked for.
test("an ambiguous mention is not decided by rules", () => {
  assert.equal(triageByRule("issue_comment", { comment: { body: "@opencode interesting, noted" } }), null)
})

test("pull requests and failing workflows are decided without a model", () => {
  assert.equal(triageByRule("pull_request", { repository: repo }).intent, INTENTS.review)
  assert.equal(triageByRule("workflow_run", { workflow_run: { conclusion: "failure" } }).intent, INTENTS.autofix)
})

// A deployment without Workers AI is not a broken deployment.
test("no model binding means no decision, not a failure", async () => {
  const decision = await triage({}, "issues", { issue: { title: "t", body: "b" } })
  assert.equal(decision, null)
})

test("the model can be turned off even when it is bound", async () => {
  const env = { AI: { run: () => assert.fail("the model must not be called") }, AI_CLASSIFY: "off" }
  const decision = await triage(env, "issues", { issue: { title: "t", body: "b" } })
  assert.equal(decision, null)
})

// A model that throws, refuses, or answers nonsense must not stop the run.
test("a failing classifier leaves the decision to the CLI", async () => {
  const env = { AI: { run: async () => ({ response: "not json" }) } }
  assert.equal(await triage(env, "issues", { issue: { title: "t", body: "b" } }), null)

  const broken = { AI: { run: async () => { throw new Error("quota") } } }
  assert.equal(await triage(broken, "issues", { issue: { title: "t", body: "b" } }), null)
})

test("the model's answer is passed through when it is valid", async () => {
  const env = { AI: { run: async () => ({ response: { intent: "answer", confidence: 0.9, reason: "asks a question" } }) } }
  const decision = await triage(env, "issues", { issue: { title: "why?", body: "why does this fail" } })
  assert.equal(decision.intent, INTENTS.answer)
  assert.match(decision.reason, /asks a question/)
})
