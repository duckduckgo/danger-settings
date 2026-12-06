import { appendFileSync } from "fs"
import { danger, markdown, message, warn } from "danger"

interface SizeReport {
    schemaVersion: number
    sha: string
    build: {
        configuration: string
        sdk: string
        sdkBuild: string
        xcode: string
        architectures: string[]
    }
    bundleBytes: number
    executableBytes: number
}

const fullSha = /^[a-f0-9]{40}$/
const bytesPerKilobyte = 1_000
const bytesPerMegabyte = 1_000_000
const megabyteDigits = { minimumFractionDigits: 1, maximumFractionDigits: 1 }
const megabyteFormat = new Intl.NumberFormat("en-US", megabyteDigits)
const signedMegabyteFormat = new Intl.NumberFormat("en-US", { ...megabyteDigits, signDisplay: "exceptZero" })
const commentMarker = "DangerID: danger-id-ios-app-size;"

function readReport(json: string | undefined): SizeReport | undefined {
    if (!json) return

    try {
        const report: SizeReport = JSON.parse(json)
        const build = report?.build
        if (report?.schemaVersion === 1 &&
            typeof report.sha === "string" && fullSha.test(report.sha) &&
            build?.configuration === "Release" &&
            build.sdk === "iphoneos" &&
            typeof build.sdkBuild === "string" && build.sdkBuild.trim() &&
            typeof build.xcode === "string" && build.xcode.trim() &&
            Array.isArray(build.architectures) && build.architectures.length > 0 &&
            build.architectures.every(arch => typeof arch === "string" && /^[a-z0-9_]+$/.test(arch)) &&
            Number.isSafeInteger(report.executableBytes) && report.executableBytes > 0 &&
            Number.isSafeInteger(report.bundleBytes) && report.bundleBytes >= report.executableBytes) {
            return report
        }
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
    }
}

function sizeThreshold(): number | undefined {
    const value = process.env.IOS_SIZE_ALERT_KB?.trim()
    if (!value || !/^\d+$/.test(value)) return

    const thresholdBytes = Number(value) * bytesPerKilobyte
    return Number.isSafeInteger(thresholdBytes) && thresholdBytes > 0 ? thresholdBytes : undefined
}

function comparableBuilds(current: SizeReport["build"], base: SizeReport["build"]): boolean {
    return current.sdkBuild === base.sdkBuild &&
        current.xcode === base.xcode &&
        JSON.stringify(current.architectures) === JSON.stringify(base.architectures)
}

function summary(contents: string) {
    const path = process.env.GITHUB_STEP_SUMMARY
    if (path) appendFileSync(path, `## iOS app size\n\n${contents}\n`)
}

function absoluteSizes(report: SizeReport): string {
    return [
        `Device Release build \`${report.sha}\`.`,
        "",
        `- App bundle: ${megabyteFormat.format(report.bundleBytes / bytesPerMegabyte)} MB`,
        `- Main executable: ${megabyteFormat.format(report.executableBytes / bytesPerMegabyte)} MB`,
    ].join("\n")
}

function comparisonRow(label: string, base: number, current: number): string {
    const baseMegabytes = megabyteFormat.format(base / bytesPerMegabyte)
    const currentMegabytes = megabyteFormat.format(current / bytesPerMegabyte)
    const change = signedMegabyteFormat.format((current - base) / bytesPerMegabyte)
    return `| ${label} | ${baseMegabytes} MB | ${currentMegabytes} MB | ${change} |`
}

function comparisonTable(current: SizeReport, baseline: SizeReport, baseSha: string): string {
    const source = baseline.sha === baseSha
        ? ""
        : ` The cached measurement is from equivalent ancestor \`${baseline.sha.slice(0, 7)}\`.`
    return [
        `Device Release build \`${current.sha.slice(0, 7)}\` compared with base \`${baseSha.slice(0, 7)}\`.${source}`,
        "",
        "| Measurement | Main branch size | PR size | Change (MB) |",
        "| --- | ---: | ---: | ---: |",
        comparisonRow("App bundle", baseline.bundleBytes, current.bundleBytes),
        comparisonRow("Main executable", baseline.executableBytes, current.executableBytes),
    ].join("\n")
}

async function hasSizeComment(): Promise<boolean> {
    if (process.env.IOS_SIZE_CAN_COMMENT !== "true") return false

    const { api, thisPR } = danger.github
    try {
        const comments = await api.paginate(api.rest.issues.listComments, {
            owner: thisPR.owner,
            repo: thisPR.repo,
            issue_number: thisPR.pull_number,
            per_page: 100,
        })
        return comments.some(comment => comment.user?.login === "github-actions[bot]" &&
            comment.body?.includes(commentMarker))
    } catch (error) {
        console.warn("Could not check the existing iOS size warning:", error instanceof Error ? error.message : String(error))
        return false
    }
}

export default async () => {
    const expectedHead = process.env.IOS_SIZE_EXPECTED_HEAD
    const expectedBase = process.env.IOS_SIZE_EXPECTED_BASE
    if (expectedHead || expectedBase) {
        const pr = danger.github?.pr
        if (pr?.state !== "open" ||
            (expectedHead && pr.head?.sha !== expectedHead) ||
            (expectedBase && pr.base?.ref !== expectedBase)) {
            summary("Skipped comparison because the pull request closed or changed after measurement.")
            return
        }
    }

    const current = readReport(process.env.IOS_SIZE_REPORT)
    if (!current) {
        summary("No valid iOS Release device measurement was available for this build.")
        return
    }

    const baseSha = process.env.IOS_SIZE_BASE_SHA
    const baseline = readReport(process.env.IOS_SIZE_BASELINE)
    if (!baseSha || !fullSha.test(baseSha)) {
        summary(`${absoluteSizes(current)}\n\nThe tested base commit could not be resolved.`)
        return
    }
    const measuredBaseSha = process.env.IOS_SIZE_MEASURED_BASE_SHA ?? baseSha
    if (!fullSha.test(measuredBaseSha) || !baseline || baseline.sha !== measuredBaseSha) {
        summary(`${absoluteSizes(current)}\n\nBase commit \`${baseSha}\`. No valid cached measurement for the tested base commit.`)
        return
    }
    if (!comparableBuilds(current.build, baseline.build)) {
        summary(`${absoluteSizes(current)}\n\nBase commit \`${baseSha}\`. The cached measurement uses a different build configuration or toolchain.`)
        return
    }

    const comparison = comparisonTable(current, baseline, baseSha)
    summary(comparison)

    const threshold = sizeThreshold()
    if (threshold === undefined) return

    if (current.bundleBytes - baseline.bundleBytes >= threshold) {
        const thresholdMegabytes = megabyteFormat.format(threshold / bytesPerMegabyte)
        warn(`The iOS Release app size grew by over ${thresholdMegabytes} MB`)
    } else if (await hasSizeComment()) {
        message("The iOS Release app size warning is resolved.")
    } else {
        return
    }

    const runURL = process.env.IOS_SIZE_RUN_URL
    markdown(runURL ? `${comparison}\n\n[Build details](${runURL})` : comparison)
}
