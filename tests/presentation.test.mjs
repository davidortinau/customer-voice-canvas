import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chartOptions, validatePresentations, exportSettings, importSettings, questionGraphic } from "../extensions/customer-voice/presentation.mjs";
import { startViewer } from "../extensions/customer-voice/server.mjs";
import { validateAppearance } from "../extensions/customer-voice/themes.mjs";

test("chart choices match the dimensions and preserve counts", () => {
    for (const kind of ["multiple", "number", "date"]) {
        assert.ok(!chartOptions({ kind }).includes("pie"));
        assert.ok(!chartOptions({ kind }).includes("stacked"));
    }
    const q = { id: "c1", label: "<script> & Long question", kind: "choice",
        answered: 10, blank: 3, valid: 10, excluded: 0,
        distribution: [{ label: "A & B", count: 7, percent: 70 }, { label: "C", count: 3, percent: 30 }] };
    for (const chart of chartOptions(q)) {
        const svg = questionGraphic(q, chart, "Eligible responses");
        assert.match(svg, /&lt;script&gt; &amp;/);
        assert.doesNotMatch(svg, /<script>|NaN|Infinity|foreignObject|href=/);
        if (chart === "table") {
            assert.match(svg, />7<\/text>/);
            assert.match(svg, />70%<\/text>/);
            assert.match(svg, />3<\/text>/);
            assert.match(svg, />30%<\/text>/);
        } else {
            assert.match(svg, /7 \/ 70%|70% \/ 7/);
            assert.match(svg, /3 \/ 30%|30% \/ 3/);
        }
        assert.match(svg, /Denominator: 10/);
    }
    for (const chart of ["pie", "donut", "stacked"]) {
        assert.doesNotMatch(questionGraphic({ ...q, distribution: [{ label: "Only", count: 10, percent: 100 }] }, chart), /NaN|Infinity/);
        assert.doesNotMatch(questionGraphic({ ...q, valid: 0, distribution: [{ label: "Only", count: 0, percent: 0 }] }, chart), /NaN|Infinity/);
    }
    assert.throws(() => questionGraphic({ ...q, kind: "multiple" }, "pie"), /not available/);
    assert.match(questionGraphic({ ...q, kind: "text", distribution: undefined }, "summary"), /counts only/);
});

test("portable settings contain configuration only and require stable matching identities", () => {
    const profile = { fields: [
        { id: "c1", header: "Question", kind: "choice", index: 0 },
        { id: "c2", header: "Email", kind: "private", index: 1 },
    ], presentations: { c1: { chart: "donut" } },
    source: "/private/report.csv", key: "secret", filters: { c1: "private filter" },
    rows: [["private answer", "private@example.test"]] };
    const settings = exportSettings(profile);
    assert.deepEqual(settings, { format: "customer-voice-presentation", version: 2,
        appearance: validateAppearance(),
        questions: [{ id: "c1", header: "Question", kind: "choice", chart: "donut" }] });
    assert.deepEqual(importSettings(profile, settings), profile.presentations);
    const { appearance, ...legacy } = settings;
    assert.deepEqual(importSettings(profile, { ...legacy, version: 1 }), profile.presentations);
    assert.throws(() => importSettings(profile, { ...settings, rows: profile.rows }), /settings file/);
    assert.throws(() => importSettings(profile, { ...settings, questions: [] }), /structure/);
    assert.throws(() => importSettings(profile, { ...settings, questions: [{ ...settings.questions[0], header: "Different" }] }), /identities/);
    assert.throws(() => validatePresentations(profile, { c9: { chart: "pie" } }), /question type/);
    assert.throws(() => validatePresentations(profile, { c1: { chart: "pie", data: [] } }), /question type/);
    const live = { ...profile, columnIds: ["question-guid", "email-guid"] };
    const liveSettings = exportSettings(live);
    assert.deepEqual(importSettings(live, liveSettings), profile.presentations);
    assert.throws(() => importSettings({ ...live, columnIds: ["different-guid", "email-guid"] }, liveSettings), /identities/);
    assert.throws(() => importSettings(profile, liveSettings), /identities/);
});

test("private unlisted counts stay visible without whole-distribution charts or shared interpretation", () => {
    const q = { id: "c2", kind: "choice", label: "Industry", allowWriteIns: true,
        answered: 200, valid: 200, blank: 1, excluded: 0, unlisted: 20,
        distribution: [{ label: "Education", count: 180, percent: 90 }] };
    assert.ok(!chartOptions(q).includes("pie"));
    assert.ok(!chartOptions(q).includes("donut"));
    assert.ok(!chartOptions(q).includes("stacked"));
    const graphic = questionGraphic(q, "horizontal");
    assert.match(graphic, /20 unlisted responses are private and not charted/);
    assert.match(graphic, /Denominator: 200/);
    const settings = exportSettings({ fields: [{ ...q, header: q.label, choices: ["Education"],
        suggestedChoices: ["Private write-in"], index: 1 }] });
    assert.doesNotMatch(JSON.stringify(settings), /Education|Private write-in|choices|allowWriteIns|unlisted/);
});

test("question interpretation saves only approved roles and labels and survives new private writeins", async () => {
    const root = await mkdtemp(join(tmpdir(), "cv-interpretation-"));
    const source = join(root, "survey.csv"), storage = join(root, "profiles");
    let viewer, second;
    try {
        const csv = "ID,Which industry best describes your organization?,Email\n" +
            Array.from({ length: 200 }, (_, i) =>
                `${i},${i < 180 ? ["Software", "Education"][i % 2] : `Private write-in ${i}`},person${i}@example.test`).join("\n");
        await writeFile(source, csv);
        viewer = await startViewer({}, { storage });
        const proposal = await viewer.operation("inspect", { path: source });
        proposal.profile.fields[1] = { ...proposal.profile.fields[1],
            kind: "text", allowWriteIns: false, choices: [] };
        const preview = await viewer.operation("preview", { ticket: proposal.ticket });
        const previewRequest = { action: "save", surveyId: preview.surveyId, question: "c2",
            sha256: preview.source.sha256, kind: "choice", allowWriteIns: true, choices: ["Software", "Education"], chart: "horizontal" };
        await assert.rejects(viewer.operation("interpretation", previewRequest), /save the profile/);
        const fresh = await viewer.operation("inspect", { path: source });
        fresh.profile.fields[1] = proposal.profile.fields[1];
        const report = await viewer.operation("confirm", { ticket: fresh.ticket, profile: fresh.profile });
        const request = { ...previewRequest, surveyId: report.surveyId };
        const file = join(storage, `${report.surveyId}.json`);
        const before = await readFile(file, "utf8");
        const suggestions = await viewer.operation("interpretation", { ...request, action: "inspect" });
        assert.deepEqual(suggestions.suggestedChoices, ["Software", "Education"]);
        assert.doesNotMatch(JSON.stringify(suggestions), /Private write-in|person\d+@/);
        assert.equal(await readFile(file, "utf8"), before);
        for (const invalid of [{ surveyId: "stale" }, { sha256: "stale" },
            { question: "c3" }, { kind: "private" }, { allowWriteIns: "yes" },
            { choices: ["Software", "Software"] }, { choices: [] }, { allowWriteIns: false }, { chart: "pie" }]) {
            await assert.rejects(viewer.operation("interpretation", { ...request, ...invalid }));
            assert.equal(await readFile(file, "utf8"), before);
            assert.equal((await viewer.operation("scope")).questions[1].kind, "text");
        }
        const next = await viewer.operation("interpretation", request);
        assert.equal(next.questions[1].kind, "choice");
        assert.equal(next.questions[1].unlisted, 20);
        const saved = await readFile(file, "utf8");
        assert.doesNotMatch(saved, /Private write-in|person\d+@/);
        assert.equal(JSON.parse(saved).profile.fields[1].allowWriteIns, true);
        const settings = await viewer.operation("settings", { surveyId: report.surveyId, action: "export" });
        assert.doesNotMatch(JSON.stringify(settings), /Software|Education|Private write-in|allowWriteIns|choices/);
        await writeFile(source, csv + "\n201,new-private@example.test,new-contact@example.test");
        const refreshed = await viewer.operation("refresh");
        assert.equal(refreshed.questions[1].unlisted, 21);
        assert.doesNotMatch(JSON.stringify(refreshed), /new-private|new-contact/);
        second = await startViewer({}, { storage });
        const reopened = await second.operation("open", { id: report.surveyId });
        assert.equal(reopened.questions[1].unlisted, 21);
        assert.equal(reopened.presentations.c2.chart, "horizontal");
        assert.deepEqual(reopened.questions[1].choices, ["Software", "Education"]);
        assert.equal(await readFile(file, "utf8"), saved);
        await viewer.operation("interpretation", { ...request, sha256: refreshed.source.sha256,
            kind: "text", choices: [], allowWriteIns: false, chart: "answers" });
        assert.equal((await viewer.operation("scope")).questions[1].kind, "text");
    } finally {
        await second?.close();
        await viewer?.close();
        await rm(root, { recursive: true, force: true });
    }
});

test("presentation saves and settings imports persist without changing profiles or response data", async () => {
    const root = await mkdtemp(join(tmpdir(), "cv-settings-"));
    const source = join(root, "survey.csv"), storage = join(root, "profiles");
    let viewer;
    try {
        await writeFile(source, "ID,Question,Written answer\n1,A,Private response\n2,B,Another private response\n");
        viewer = await startViewer({}, { storage });
        const proposal = await viewer.operation("inspect", { path: source });
        proposal.profile.fields[2].kind = "text";
        proposal.profile.fields[2].choices = [];
        const report = await viewer.operation("confirm", { ticket: proposal.ticket, profile: proposal.profile });
        const file = join(storage, `${report.surveyId}.json`);
        const original = JSON.parse(await readFile(file, "utf8"));
        const request = { surveyId: report.surveyId };
        await viewer.operation("presentation", { ...request, presentations: { c2: { chart: "dot" } } });
        assert.equal((await viewer.operation("open", { id: report.surveyId })).presentations.c2.chart, "dot");
        const settings = await viewer.operation("settings", { ...request, action: "export" });
        assert.doesNotMatch(JSON.stringify(settings), /Private response|private response|survey.csv|rows|sha256/);
        settings.questions[0].chart = "donut";
        const before = await readFile(file, "utf8");
        await viewer.operation("settings", { ...request, action: "check", settings });
        assert.equal(await readFile(file, "utf8"), before);
        await assert.rejects(viewer.operation("settings", { ...request, action: "apply",
            settings: { ...settings, version: 9 } }), /settings file/);
        assert.equal(await readFile(file, "utf8"), before);
        await viewer.operation("settings", { ...request, action: "apply", settings });
        const after = JSON.parse(await readFile(file, "utf8"));
        assert.deepEqual(after.profile.fields, original.profile.fields);
        assert.deepEqual(after.source, original.source);
        assert.equal(after.key, original.key);
        assert.equal(after.profile.presentations.c2.chart, "donut");
        assert.doesNotMatch(await readFile(file, "utf8"), /Private response/);
        await assert.rejects(viewer.operation("presentation", { surveyId: "stale", presentations: {} }), /report changed/);
        const previewProposal = await viewer.operation("inspect", { path: source });
        await viewer.operation("preview", { ticket: previewProposal.ticket });
        await assert.rejects(viewer.operation("presentation", { ...request, presentations: {} }), /save the profile/);
        assert.equal(JSON.parse(await readFile(file, "utf8")).profile.presentations.c2.chart, "donut");
    } finally {
        await viewer?.close();
        await rm(root, { recursive: true, force: true });
    }
});
