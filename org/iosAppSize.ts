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
const wholeNumber = new Intl.NumberFormat("en-US")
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

function wholeKilobytes(bytes: number): number {
    const magnitude = Math.round(Math.abs(bytes) / bytesPerKilobyte)
    return bytes < 0 && magnitude !== 0 ? -magnitude : magnitude
}

function absoluteSizes(report: SizeReport): string {
    return [
        `Device Release build \`${report.sha}\`.`,
        "",
        `- App bundle: ${wholeNumber.format(wholeKilobytes(report.bundleBytes))} KB`,
        `- Main executable: ${wholeNumber.format(wholeKilobytes(report.executableBytes))} KB`,
    ].join("\n")
}

function comparisonRow(label: string, base: number, current: number): string {
    const delta = current - base
    const deltaKilobytes = wholeKilobytes(delta)
    const change = (deltaKilobytes > 0 ? "+" : "") + wholeNumber.format(deltaKilobytes)
    const percent = ((delta / base) * 100).toFixed(2)
    const changePercent = Number(percent) === 0 ? "0.00" : (delta > 0 ? "+" : "") + percent
    const baseKilobytes = wholeNumber.format(wholeKilobytes(base))
    const currentKilobytes = wholeNumber.format(wholeKilobytes(current))
    return `| ${label} | ${baseKilobytes} KB | ${currentKilobytes} KB | ${change} | ${changePercent}% |`
}

function comparisonTable(current: SizeReport, baseline: SizeReport): string {
    return [
        `Device Release build \`${current.sha.slice(0, 7)}\` compared with base \`${baseline.sha.slice(0, 7)}\`.`,
        "",
        "| Measurement | Main branch size | PR size | Change (KB) | Change (%) |",
        "| --- | ---: | ---: | ---: | ---: |",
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
    if (!baseline || baseline.sha !== baseSha) {
        summary(`${absoluteSizes(current)}\n\nBase commit \`${baseSha}\`. No valid cached measurement for the tested base commit.`)
        return
    }
    if (!comparableBuilds(current.build, baseline.build)) {
        summary(`${absoluteSizes(current)}\n\nBase commit \`${baseSha}\`. The cached measurement uses a different build configuration or toolchain.`)
        return
    }

    const comparison = comparisonTable(current, baseline)
    summary(comparison)

    const threshold = sizeThreshold()
    if (threshold === undefined) return

    if (current.bundleBytes - baseline.bundleBytes >= threshold) {
        warn("The iOS Release app bundle grew by at least the configured threshold.")
    } else if (await hasSizeComment()) {
        message("The iOS Release app size warning is resolved.")
    } else {
        return
    }

    const runURL = process.env.IOS_SIZE_RUN_URL
    markdown(runURL ? `${comparison}\n\n[Build details](${runURL})` : comparison)
}
