jest.mock("danger", () => ({
    danger: {
        github: {
            api: { paginate: jest.fn(), rest: { issues: { listComments: jest.fn() } } },
            thisPR: { owner: "duckduckgo", repo: "apple-browsers", pull_number: 27 },
        },
    },
    markdown: jest.fn(),
    message: jest.fn(),
    warn: jest.fn(),
}))
jest.mock("fs", () => ({ appendFileSync: jest.fn() }))

import { appendFileSync } from "fs"
import { danger, markdown, message, warn } from "danger"
import iosAppSize from "../org/iosAppSize"

const currentSha = "b".repeat(40)
const baseSha = "a".repeat(40)
const ancestorSha = "c".repeat(40)
const build = {
    configuration: "Release",
    sdk: "iphoneos",
    sdkBuild: "24A1",
    xcode: "Xcode 27.0\nBuild version 18A1",
    deviceModel: "iPhone19,2",
    exportMethod: "release-testing",
}
const phone = { model: "iPhone19,2", osVersion: "27.0", downloadKB: 50_000, installKB: 75_000 }
const olderPhone = { model: "iPhone16,1", osVersion: "18.0", downloadKB: 45_000, installKB: 70_000 }
const baseline = { sha: baseSha, build, iphones: [olderPhone, phone], universal: { downloadKB: 60_000, installKB: 100_000 } }
const current = {
    ...baseline,
    sha: currentSha,
    iphones: [olderPhone, { ...phone, downloadKB: 51_025, installKB: 74_999 }],
    universal: { downloadKB: 60_300, installKB: 100_400 },
}
const referenceLabel = "`iPhone19,2` (iOS 27.0)"
const referenceWarning = "The estimated iOS Release download size grew by over 1.0 MB. The largest increase was 1.0 MB for `iPhone19,2`."
const resolvedMessage = "The estimated iOS Release download size warning is resolved."
const olderLabel = "`iPhone16,1` (iOS 18.0)"

function withPhone(report: typeof current, sizes: Partial<typeof phone>) {
    return { ...report, iphones: report.iphones.map(variant => variant.model === phone.model ? { ...variant, ...sizes } : variant) }
}

const runURL = "https://github.com/duckduckgo/apple-browsers/actions/runs/123"
const summaryPath = "/tmp/size-summary.md"
const originalEnvironment = process.env
const openPR = { state: "open", head: { sha: currentSha }, base: { ref: "main" } }
const github = danger.github as unknown as { pr?: typeof openPR }
const paginate = danger.github.api.paginate as unknown as jest.Mock
const existingWarning = {
    user: { login: "github-actions[bot]" },
    body: "iOS size notice\n<!-- DangerID: danger-id-ios-app-size; -->",
}

beforeEach(() => {
    process.env = {
        ...originalEnvironment,
        IOS_SIZE_REPORT: JSON.stringify(current),
        IOS_SIZE_BASELINE: JSON.stringify(baseline),
        IOS_SIZE_BASE_SHA: baseSha,
        IOS_SIZE_ALERT_KB: "1024",
        IOS_SIZE_RUN_URL: runURL,
        IOS_SIZE_CAN_COMMENT: "true",
        GITHUB_STEP_SUMMARY: summaryPath,
    }
    delete process.env.IOS_SIZE_MEASURED_BASE_SHA
    delete process.env.IOS_SIZE_EXPECTED_HEAD
    delete process.env.IOS_SIZE_EXPECTED_BASE
    github.pr = openPR
    jest.clearAllMocks()
    paginate.mockResolvedValue([])
})

afterEach(() => {
    process.env = originalEnvironment
})

function expectNoFeedback() {
    expect(warn).not.toHaveBeenCalled()
    expect(message).not.toHaveBeenCalled()
    expect(markdown).not.toHaveBeenCalled()
}

it("warns one decimal KB above the limit and formats both sizes and the run link", async () => {
    delete github.pr

    await iosAppSize()

    expect(warn).toHaveBeenCalledWith(referenceWarning)
    expect(markdown).toHaveBeenCalledWith(expect.stringContaining("| Measurement | Main branch size | PR size | Change (MB) |"))
    expect(markdown).not.toHaveBeenCalledWith(expect.stringContaining("%"))
    expect(markdown).toHaveBeenCalledWith(expect.stringContaining("<summary>Other iPhone variants</summary>"))
    expect(markdown).toHaveBeenCalledWith(expect.stringContaining(`| ${referenceLabel} download | 50.0 MB | 51.0 MB | **+1.0** |`))
    expect(markdown).toHaveBeenCalledWith(expect.stringContaining(`| ${referenceLabel} install | 75.0 MB | 75.0 MB | 0.0 |`))
    expect(markdown).toHaveBeenCalledWith(expect.stringContaining("| Universal download | 60.0 MB | 60.3 MB | +0.3 |"))
    expect(markdown).toHaveBeenCalledWith(expect.stringContaining("| Universal install | 100.0 MB | 100.4 MB | +0.4 |"))
    expect(markdown).toHaveBeenCalledWith(expect.stringContaining(`[Build details](${runURL})`))
    const comparedCommits = "Device Release build `bbbbbbb` compared with base `aaaaaaa`."
    expect(markdown).toHaveBeenCalledWith(expect.stringContaining(comparedCommits))
    expect(appendFileSync).toHaveBeenCalledWith(summaryPath, expect.stringContaining(comparedCommits))
    expect(paginate).not.toHaveBeenCalled()
})

it("reports the comparison when the open pull request still matches the expected head and base", async () => {
    process.env.IOS_SIZE_EXPECTED_HEAD = currentSha
    process.env.IOS_SIZE_EXPECTED_BASE = "main"

    await iosAppSize()

    expect(warn).toHaveBeenCalledWith(referenceWarning)
    expect(markdown).toHaveBeenCalledWith(expect.stringContaining(`| ${referenceLabel} download | 50.0 MB | 51.0 MB | **+1.0** |`))
})

it.each([
    { state: "closed" },
    { head: { sha: ancestorSha } },
    { base: { ref: "release" } },
])("skips feedback when the pull request is stale (%p)", async changedPR => {
    process.env.IOS_SIZE_EXPECTED_HEAD = currentSha
    process.env.IOS_SIZE_EXPECTED_BASE = "main"
    github.pr = { ...openPR, ...changedPR }

    await iosAppSize()

    expectNoFeedback()
    expect(paginate).not.toHaveBeenCalled()
    expect(appendFileSync).toHaveBeenCalledWith(summaryPath, expect.stringContaining(
        "Skipped comparison because the pull request closed or changed after measurement.",
    ))
})

it("skips feedback when expected pull request information is unavailable", async () => {
    process.env.IOS_SIZE_EXPECTED_HEAD = currentSha
    delete github.pr

    await iosAppSize()

    expectNoFeedback()
    expect(appendFileSync).toHaveBeenCalledWith(summaryPath, expect.stringContaining("Skipped comparison"))
})

it("keeps the exact comparison unchanged when the measured SHA matches the base", async () => {
    process.env.IOS_SIZE_MEASURED_BASE_SHA = baseSha

    await iosAppSize()

    expect(markdown).toHaveBeenCalledWith(expect.stringContaining("compared with base `aaaaaaa`."))
    expect(markdown).not.toHaveBeenCalledWith(expect.stringContaining("equivalent ancestor"))
})

it("identifies both the tested base and the equivalent ancestor used for the cached size", async () => {
    process.env.IOS_SIZE_MEASURED_BASE_SHA = ancestorSha
    process.env.IOS_SIZE_BASELINE = JSON.stringify(withPhone({ ...baseline, sha: ancestorSha }, { downloadKB: 49_724 }))

    await iosAppSize()

    const source = "compared with base `aaaaaaa`. The cached measurement is from equivalent ancestor `ccccccc`."
    expect(markdown).toHaveBeenCalledWith(expect.stringContaining(source))
    expect(appendFileSync).toHaveBeenCalledWith(summaryPath, expect.stringContaining(source))
    expect(markdown).toHaveBeenCalledWith(expect.stringContaining(`| ${referenceLabel} download | 49.7 MB | 51.0 MB | **+1.3** |`))
})

it.each(["d".repeat(40), "not a commit", ""])("rejects a cached ancestor that does not match a valid measured SHA (%s)", async measuredSha => {
    process.env.IOS_SIZE_MEASURED_BASE_SHA = measuredSha
    process.env.IOS_SIZE_BASELINE = JSON.stringify({ ...baseline, sha: ancestorSha })

    await iosAppSize()

    expectNoFeedback()
    expect(paginate).not.toHaveBeenCalled()
    expect(appendFileSync).toHaveBeenCalledWith(summaryPath, expect.stringContaining("No valid cached measurement"))
})

it("rejects an equivalent ancestor report from a different toolchain", async () => {
    process.env.IOS_SIZE_MEASURED_BASE_SHA = ancestorSha
    process.env.IOS_SIZE_BASELINE = JSON.stringify({ ...baseline, sha: ancestorSha, build: { ...build, sdkBuild: "24A2" } })

    await iosAppSize()

    expectNoFeedback()
    expect(appendFileSync).toHaveBeenCalledWith(summaryPath, expect.stringContaining("different device model or build toolchain"))
})

it("formats a fractional MB threshold with one decimal place", async () => {
    process.env.IOS_SIZE_ALERT_KB = "500"

    await iosAppSize()

    expect(warn).toHaveBeenCalledWith("The estimated iOS Release download size grew by over 0.5 MB. The largest increase was 1.0 MB for `iPhone19,2`.")
})

it.each([51_023, 51_024])("does not warn at or below the download threshold (%d KB) even if install sizes grow", async downloadKB => {
    process.env.IOS_SIZE_REPORT = JSON.stringify({
        ...withPhone(current, { downloadKB, installKB: 100_000 }),
        universal: { downloadKB: 61_024, installKB: 125_000 },
    })
    paginate.mockResolvedValue([
        { user: { login: "human" }, body: existingWarning.body },
        { user: existingWarning.user, body: "DangerID: danger-id-Danger;" },
    ])

    await iosAppSize()

    expectNoFeedback()
    expect(paginate).toHaveBeenCalledWith(danger.github.api.rest.issues.listComments, {
        owner: "duckduckgo", repo: "apple-browsers", issue_number: 27, per_page: 100,
    })
    expect(appendFileSync).toHaveBeenCalledWith(summaryPath, expect.stringContaining(`| ${referenceLabel} download | 50.0 MB | 51.0 MB | +1.0 |`))
    expect(appendFileSync).toHaveBeenCalledWith(summaryPath, expect.stringContaining(`| ${referenceLabel} install | 75.0 MB | 100.0 MB | +25.0 |`))
    expect(appendFileSync).toHaveBeenCalledWith(summaryPath, expect.stringContaining("| Universal download | 60.0 MB | 61.0 MB | +1.0 |"))
})

it("warns when only the universal download crosses the limit", async () => {
    process.env.IOS_SIZE_REPORT = JSON.stringify({
        ...withPhone(current, { downloadKB: 50_500 }),
        universal: { ...current.universal, downloadKB: 61_100 },
    })

    await iosAppSize()

    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith("The estimated iOS Release download size grew by over 1.0 MB. The largest increase was 1.1 MB for Universal.")
    expect(markdown).toHaveBeenCalledWith(expect.stringContaining("| Universal download | 60.0 MB | 61.1 MB | **+1.1** |"))
})

it("includes older devices and sends one warning when several variants cross the limit", async () => {
    process.env.IOS_SIZE_REPORT = JSON.stringify({
        ...current,
        iphones: [{ ...olderPhone, downloadKB: 46_500 }, current.iphones[1]],
    })

    await iosAppSize()

    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith("The estimated iOS Release download size grew by over 1.0 MB. The largest increase was 1.5 MB for `iPhone16,1`.")
    expect(markdown).toHaveBeenCalledWith(expect.stringContaining(`| ${olderLabel} download | 45.0 MB | 46.5 MB | **+1.5** |`))
    expect(appendFileSync).toHaveBeenCalledWith(summaryPath, expect.stringContaining(`| ${olderLabel} download | 45.0 MB | 46.5 MB | **+1.5** |`))
})

it("shows new and removed iOS slices without comparing different OS versions of the same model", async () => {
    process.env.IOS_SIZE_REPORT = JSON.stringify({
        ...withPhone(current, { downloadKB: 50_500 }),
        iphones: [{ ...olderPhone, osVersion: "18.1", downloadKB: 49_500 }, { ...phone, downloadKB: 50_500 }],
    })

    await iosAppSize()

    expectNoFeedback()
    expect(appendFileSync).toHaveBeenCalledWith(summaryPath, expect.stringContaining("| `iPhone16,1` (iOS 18.1) download | — | 49.5 MB | — |"))
    expect(appendFileSync).toHaveBeenCalledWith(summaryPath, expect.stringContaining(`| ${olderLabel} download | 45.0 MB | — | — |`))
})

it("marks the existing bot size warning as resolved with the valid comparison", async () => {
    process.env.IOS_SIZE_REPORT = JSON.stringify(withPhone(current, { downloadKB: 49_999 }))
    paginate.mockResolvedValue([existingWarning])

    await iosAppSize()

    expect(warn).not.toHaveBeenCalled()
    expect(message).toHaveBeenCalledWith(resolvedMessage)
    expect(markdown).not.toHaveBeenCalled()
    expect(appendFileSync).toHaveBeenCalledWith(summaryPath, expect.stringContaining(`| ${referenceLabel} download | 50.0 MB | 50.0 MB | 0.0 |`))
})

it("leaves an already resolved comment alone", async () => {
    process.env.IOS_SIZE_REPORT = JSON.stringify(withPhone(current, { downloadKB: 49_999 }))
    paginate.mockResolvedValue([{ ...existingWarning, body: `${resolvedMessage}\n${existingWarning.body}` }])

    await iosAppSize()

    expectNoFeedback()
    expect(appendFileSync).toHaveBeenCalledWith(summaryPath, expect.stringContaining(`| ${referenceLabel} download | 50.0 MB | 50.0 MB | 0.0 |`))
})

it("groups equal iOS versions for a model and keeps raw size differences visible", async () => {
    process.env.IOS_SIZE_BASELINE = JSON.stringify({
        ...baseline,
        iphones: [...baseline.iphones, { ...phone, osVersion: "27.1" }, { ...phone, osVersion: "27.2" }],
    })
    process.env.IOS_SIZE_REPORT = JSON.stringify({
        ...current,
        iphones: [
            ...current.iphones,
            { ...current.iphones[1], osVersion: "27.1" },
            { ...current.iphones[1], osVersion: "27.2", installKB: 74_998 },
        ],
    })

    await iosAppSize()

    const grouped = "| `iPhone19,2` (iOS 27.0, 27.1) download | 50.0 MB | 51.0 MB | **+1.0** |"
    const separate = "| `iPhone19,2` (iOS 27.2) download | 50.0 MB | 51.0 MB | **+1.0** |"
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(referenceWarning)
    expect(markdown).toHaveBeenCalledWith(expect.stringContaining(grouped))
    expect(markdown).toHaveBeenCalledWith(expect.stringContaining(separate))
    expect(appendFileSync).toHaveBeenCalledWith(summaryPath, expect.stringContaining(grouped))
})

it("rounds decimal MB sizes and displays meaningful increases and decreases", async () => {
    process.env.IOS_SIZE_BASELINE = JSON.stringify(baseline)
    process.env.IOS_SIZE_REPORT = JSON.stringify(withPhone(current, { downloadKB: 50_050, installKB: 74_940 }))

    await iosAppSize()

    expect(appendFileSync).toHaveBeenCalledWith(summaryPath, expect.stringContaining(`| ${referenceLabel} download | 50.0 MB | 50.1 MB | +0.1 |`))
    expect(appendFileSync).toHaveBeenCalledWith(summaryPath, expect.stringContaining(`| ${referenceLabel} install | 75.0 MB | 74.9 MB | -0.1 |`))
})

it.each(["", "not JSON", JSON.stringify({ ...baseline, sha: currentSha }), JSON.stringify(withPhone(baseline, { downloadKB: -1 }))])(
    "shows measured sizes without feedback when the baseline is missing, invalid, or stale (%s)",
    async invalidBaseline => {
        process.env.IOS_SIZE_BASELINE = invalidBaseline

        await iosAppSize()

        expectNoFeedback()
        expect(paginate).not.toHaveBeenCalled()
        expect(appendFileSync).toHaveBeenCalledWith(summaryPath, expect.stringContaining(`| ${referenceLabel} | 51.0 MB | 75.0 MB |`))
        expect(appendFileSync).toHaveBeenCalledWith(summaryPath, expect.stringContaining("| Universal | 60.3 MB | 100.4 MB |"))
        expect(appendFileSync).toHaveBeenCalledWith(summaryPath, expect.stringContaining("No valid cached measurement"))
    },
)

it.each([{ sdkBuild: "24A2" }, { xcode: "Xcode 27.1" }, { deviceModel: "iPhone17,5" }])(
    "discards cached measurements for a different build identity (%p)",
    async change => {
        process.env.IOS_SIZE_BASELINE = JSON.stringify({ ...baseline, build: { ...build, ...change } })

        await iosAppSize()

        expectNoFeedback()
        expect(paginate).not.toHaveBeenCalled()
        expect(appendFileSync).toHaveBeenCalledWith(summaryPath, expect.stringContaining("different device model or build toolchain"))
    },
)

it.each([undefined, "", " ", "0", "-1", "1.5", "1e3", "9007199254740991"])(
    "still writes the complete comparison when the threshold is disabled (%s)",
    async threshold => {
        if (threshold === undefined) delete process.env.IOS_SIZE_ALERT_KB
        else process.env.IOS_SIZE_ALERT_KB = threshold

        await iosAppSize()

        expectNoFeedback()
        expect(paginate).not.toHaveBeenCalled()
        expect(appendFileSync).toHaveBeenCalledWith(summaryPath, expect.stringContaining(`| ${referenceLabel} download | 50.0 MB | 51.0 MB`))
        const diagnostic = expect.stringContaining("Set IOS_SIZE_ALERT_KB to a positive whole number of KB.")
        if (threshold?.trim()) {
            expect(appendFileSync).toHaveBeenCalledWith(summaryPath, diagnostic)
        } else {
            expect(appendFileSync).not.toHaveBeenCalledWith(summaryPath, diagnostic)
        }
    },
)

it("does not look up resolution feedback in a read-only run", async () => {
    process.env.IOS_SIZE_CAN_COMMENT = "false"
    process.env.IOS_SIZE_REPORT = JSON.stringify(withPhone(current, { downloadKB: 50_000 }))

    await iosAppSize()

    expectNoFeedback()
    expect(paginate).not.toHaveBeenCalled()
})

it("logs only the error message if comment lookup fails", async () => {
    process.env.IOS_SIZE_REPORT = JSON.stringify(withPhone(current, { downloadKB: 50_000 }))
    paginate.mockRejectedValueOnce(Object.assign(new Error("Comments unavailable"), {
        request: { headers: { authorization: "secret" } },
    }))
    const log = jest.spyOn(console, "warn").mockImplementation(() => {})

    try {
        await iosAppSize()

        expectNoFeedback()
        expect(log).toHaveBeenCalledWith("Could not check the existing iOS size warning:", "Comments unavailable")
    } finally {
        log.mockRestore()
    }
})

it.each([
    { build: { ...build, deviceModel: "iPhone 17" } },
    { build: { ...build, deviceModel: "iPad16,3" } },
    { build: { ...build, exportMethod: "app-store-connect" } },
    { iphones: [] },
    { iphones: [{ ...phone, osVersion: "next" }] },
    { iphones: [{ ...phone, downloadKB: undefined }] },
    { iphones: [{ ...phone, downloadKB: 0 }] },
    { iphones: [{ ...phone, downloadKB: 51_024.5 }] },
    { iphones: [{ ...phone, installKB: undefined }] },
    { iphones: [{ ...phone, installKB: 49_999 }] },
    { iphones: [{ ...phone, installKB: 75_000.5 }] },
    { iphones: [phone, phone] },
    { universal: { installKB: 100_000 } },
    { universal: { downloadKB: 60_300, installKB: 60_299 } },
])("rejects a malformed release size estimate (%p)", async change => {
    process.env.IOS_SIZE_REPORT = JSON.stringify({ ...current, ...change })

    await iosAppSize()

    expectNoFeedback()
    expect(paginate).not.toHaveBeenCalled()
    expect(appendFileSync).toHaveBeenCalledWith(summaryPath, expect.stringContaining("No valid iOS Release device size estimate"))
})

it("explains an invalid current measurement in the summary", async () => {
    process.env.IOS_SIZE_REPORT = "null"

    await iosAppSize()

    expectNoFeedback()
    expect(appendFileSync).toHaveBeenCalledWith(summaryPath, expect.stringContaining("No valid iOS Release device size estimate"))
})
