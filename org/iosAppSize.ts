import { appendFileSync } from "fs"
import { danger, markdown, message, warn } from "danger"

interface SizeReport {
    sha: string
    build: {
        configuration: string
        sdk: string
        sdkBuild: string
        xcode: string
        deviceModel: string
        exportMethod: string
    }
    downloadKB: number
    installKB: number
    universalDownloadKB: number
    universalInstallKB: number
}

const fullSha = /^[a-f0-9]{40}$/
const bytesPerKilobyte = 1_000
const kilobytesPerMegabyte = 1_000
const megabyteDigits = { minimumFractionDigits: 1, maximumFractionDigits: 1 }
const megabyteFormat = new Intl.NumberFormat("en-US", megabyteDigits)
const signedMegabyteFormat = new Intl.NumberFormat("en-US", { ...megabyteDigits, signDisplay: "exceptZero" })
const commentMarker = "DangerID: danger-id-ios-app-size;"

function validSizes(download: number, install: number): boolean {
    return Number.isSafeInteger(download) && download > 0 &&
        Number.isSafeInteger(install) && install >= download
}

function readReport(json: string | undefined): SizeReport | undefined {
    if (!json) return

    try {
        const report: SizeReport = JSON.parse(json)
        const build = report?.build
        if (typeof report?.sha === "string" && fullSha.test(report.sha) &&
            build?.configuration === "Release" &&
            build.sdk === "iphoneos" &&
            typeof build.sdkBuild === "string" && build.sdkBuild.trim() &&
            typeof build.xcode === "string" && build.xcode.trim() &&
            typeof build.deviceModel === "string" && /^iPhone\d+,\d+$/.test(build.deviceModel) &&
            build.exportMethod === "release-testing" &&
            validSizes(report.downloadKB, report.installKB) &&
            validSizes(report.universalDownloadKB, report.universalInstallKB)) {
            return report
        }
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
    }
}

function sizeThreshold(): number | undefined {
    const value = process.env.IOS_SIZE_ALERT_KB?.trim()
    if (!value || !/^\d+$/.test(value)) return

    const thresholdKB = Number(value)
    return Number.isSafeInteger(thresholdKB * bytesPerKilobyte) && thresholdKB > 0 ? thresholdKB : undefined
}

function comparableBuilds(current: SizeReport["build"], base: SizeReport["build"]): boolean {
    return current.sdkBuild === base.sdkBuild &&
        current.xcode === base.xcode &&
        current.deviceModel === base.deviceModel
}

function summary(contents: string) {
    const path = process.env.GITHUB_STEP_SUMMARY
    if (path) appendFileSync(path, `## iOS app size\n\n${contents}\n`)
}

function absoluteSizes(report: SizeReport): string {
    return [
        `Xcode estimates for device Release build \`${report.sha.slice(0, 7)}\` on representative device \`${report.build.deviceModel}\`.`,
        "",
        `- Estimated download: ${megabyteFormat.format(report.downloadKB / kilobytesPerMegabyte)} MB`,
        `- Estimated install: ${megabyteFormat.format(report.installKB / kilobytesPerMegabyte)} MB`,
        `- Universal download: ${megabyteFormat.format(report.universalDownloadKB / kilobytesPerMegabyte)} MB`,
        `- Universal install: ${megabyteFormat.format(report.universalInstallKB / kilobytesPerMegabyte)} MB`,
    ].join("\n")
}

function comparisonRow(label: string, base: number, current: number): string {
    const baseMegabytes = megabyteFormat.format(base / kilobytesPerMegabyte)
    const currentMegabytes = megabyteFormat.format(current / kilobytesPerMegabyte)
    const change = signedMegabyteFormat.format((current - base) / kilobytesPerMegabyte)
    return `| ${label} | ${baseMegabytes} MB | ${currentMegabytes} MB | ${change} |`
}

function comparisonTable(current: SizeReport, baseline: SizeReport, baseSha: string): string {
    const source = baseline.sha === baseSha
        ? ""
        : ` The cached measurement is from equivalent ancestor \`${baseline.sha.slice(0, 7)}\`.`
    return [
        `Device Release build \`${current.sha.slice(0, 7)}\` compared with base \`${baseSha.slice(0, 7)}\`.${source}`,
        "",
        `Xcode estimates for representative device \`${current.build.deviceModel}\`. Warnings use the iPhone download estimate.`,
        "",
        "| Measurement | Main branch size | PR size | Change (MB) |",
        "| --- | ---: | ---: | ---: |",
        comparisonRow("Estimated download", baseline.downloadKB, current.downloadKB),
        comparisonRow("Estimated install", baseline.installKB, current.installKB),
        comparisonRow("Universal download", baseline.universalDownloadKB, current.universalDownloadKB),
        comparisonRow("Universal install", baseline.universalInstallKB, current.universalInstallKB),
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
        summary("No valid iOS Release device size estimate was available for this build.")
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
        summary(`${absoluteSizes(current)}\n\nBase commit \`${baseSha.slice(0, 7)}\`. No valid cached measurement for the tested base commit.`)
        return
    }
    if (!comparableBuilds(current.build, baseline.build)) {
        summary(`${absoluteSizes(current)}\n\nBase commit \`${baseSha.slice(0, 7)}\`. The cached measurement uses a different device model or build toolchain.`)
        return
    }

    const comparison = comparisonTable(current, baseline, baseSha)
    summary(comparison)

    const threshold = sizeThreshold()
    if (threshold === undefined) return

    if (current.downloadKB - baseline.downloadKB > threshold) {
        const thresholdMegabytes = megabyteFormat.format(threshold / kilobytesPerMegabyte)
        warn(`The estimated iOS Release download size grew by over ${thresholdMegabytes} MB`)
    } else if (await hasSizeComment()) {
        message("The estimated iOS Release download size warning is resolved.")
    } else {
        return
    }

    const runURL = process.env.IOS_SIZE_RUN_URL
    markdown(runURL ? `${comparison}\n\n[Build details](${runURL})` : comparison)
}
