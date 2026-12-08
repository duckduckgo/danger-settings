import { appendFileSync } from "fs"
import { danger, markdown, message, warn } from "danger"

interface Sizes {
    downloadKB: number
    installKB: number
}

interface SizeReport {
    sha: string
    build: {
        configuration: string
        sdk: string
        sdkBuild: string
        xcode: string
        exportMethod: string
    }
    universal: Sizes
}

const fullSha = /^[a-f0-9]{40}$/
const bytesPerKilobyte = 1_000
const kilobytesPerMegabyte = 1_000
const megabyteDigits = { minimumFractionDigits: 1, maximumFractionDigits: 1 }
const megabyteFormat = new Intl.NumberFormat("en-US", megabyteDigits)
const signedMegabyteFormat = new Intl.NumberFormat("en-US", { ...megabyteDigits, signDisplay: "exceptZero" })
const commentMarker = "DangerID: danger-id-ios-app-size;"
const resolvedMessage = "The estimated iOS Release download size warning is resolved."

function validSizes(sizes: Sizes | undefined): boolean {
    return !!sizes && Number.isSafeInteger(sizes.downloadKB) && sizes.downloadKB > 0 &&
        Number.isSafeInteger(sizes.installKB) && sizes.installKB >= sizes.downloadKB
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
            build.exportMethod === "release-testing" &&
            validSizes(report.universal)) {
            return report
        }
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
    }
}

function sizeThreshold(value: string | undefined): number | undefined {
    if (!value || !/^\d+$/.test(value)) return

    const thresholdKB = Number(value)
    return Number.isSafeInteger(thresholdKB * bytesPerKilobyte) && thresholdKB > 0 ? thresholdKB : undefined
}

function comparableBuilds(current: SizeReport["build"], base: SizeReport["build"]): boolean {
    return current.sdkBuild === base.sdkBuild && current.xcode === base.xcode
}

function summary(contents: string) {
    const path = process.env.GITHUB_STEP_SUMMARY
    if (path) appendFileSync(path, `## iOS app size\n\n${contents}\n`)
}

function formatSize(size: number): string {
    return `${megabyteFormat.format(size / kilobytesPerMegabyte)} MB`
}

function absoluteSizes(report: SizeReport): string {
    return [
        `Estimated sizes for Release build \`${report.sha.slice(0, 7)}\`.`,
        "",
        "| Variant | Estimated download | Estimated install |",
        "| --- | ---: | ---: |",
        `| Universal | ${formatSize(report.universal.downloadKB)} | ${formatSize(report.universal.installKB)} |`,
    ].join("\n")
}

function comparisonRow(label: string, base: number, current: number, threshold?: number): string {
    const delta = current - base
    const change = signedMegabyteFormat.format(delta / kilobytesPerMegabyte)
    const emphasized = threshold !== undefined && delta > threshold ? `**${change}**` : change
    return `| ${label} | ${formatSize(base)} | ${formatSize(current)} | ${emphasized} |`
}

function comparisonTable(base: Sizes, current: Sizes, threshold?: number): string {
    return [
        "| Measurement | Main branch size | PR size | Change (MB) |",
        "| --- | ---: | ---: | ---: |",
        comparisonRow("Universal download", base.downloadKB, current.downloadKB, threshold),
        comparisonRow("Universal install", base.installKB, current.installKB),
    ].join("\n")
}

function comparisonHeading(current: SizeReport, baseline: SizeReport, baseSha: string): string {
    const source = baseline.sha === baseSha
        ? ""
        : ` The cached measurement is from equivalent ancestor \`${baseline.sha.slice(0, 7)}\`.`
    return `Release build \`${current.sha.slice(0, 7)}\` compared with base \`${baseSha.slice(0, 7)}\`.${source}`
}

async function hasActiveSizeWarning(): Promise<boolean> {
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
            comment.body?.includes(commentMarker) && !comment.body.includes(resolvedMessage))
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

    const configuredThreshold = process.env.IOS_SIZE_ALERT_KB?.trim()
    const threshold = sizeThreshold(configuredThreshold)
    const thresholdNote = configuredThreshold && threshold === undefined
        ? "Size warnings are disabled. Set IOS_SIZE_ALERT_KB to a positive whole number of KB."
        : undefined
    const writeSummary = (contents: string) => summary(thresholdNote ? `${contents}\n\n${thresholdNote}` : contents)

    const current = readReport(process.env.IOS_SIZE_REPORT)
    if (!current) {
        writeSummary("No valid iOS Release size estimate was available for this build.")
        return
    }

    const baseSha = process.env.IOS_SIZE_BASE_SHA
    const baseline = readReport(process.env.IOS_SIZE_BASELINE)
    if (!baseSha || !fullSha.test(baseSha)) {
        writeSummary(`${absoluteSizes(current)}\n\nThe tested base commit could not be resolved.`)
        return
    }
    const measuredBaseSha = process.env.IOS_SIZE_MEASURED_BASE_SHA ?? baseSha
    if (!fullSha.test(measuredBaseSha) || !baseline || baseline.sha !== measuredBaseSha) {
        writeSummary(`${absoluteSizes(current)}\n\nBase commit \`${baseSha.slice(0, 7)}\`. No valid cached measurement for the tested base commit.`)
        return
    }
    if (!comparableBuilds(current.build, baseline.build)) {
        writeSummary(`${absoluteSizes(current)}\n\nBase commit \`${baseSha.slice(0, 7)}\`. The cached measurement uses a different build toolchain.`)
        return
    }

    const heading = comparisonHeading(current, baseline, baseSha)
    const table = comparisonTable(baseline.universal, current.universal, threshold)
    const comparison = `${heading}\n\n${table}`
    writeSummary(comparison)
    if (threshold === undefined) return

    if (current.universal.downloadKB - baseline.universal.downloadKB <= threshold) {
        if (await hasActiveSizeWarning()) message(resolvedMessage)
        return
    }

    warn(`The estimated iOS Release download size grew by over ${formatSize(threshold)}.`)
    const runURL = process.env.IOS_SIZE_RUN_URL
    markdown(runURL ? `${comparison}\n\n[Build details](${runURL})` : comparison)
}
