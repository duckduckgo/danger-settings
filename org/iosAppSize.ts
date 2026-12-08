import { appendFileSync } from "fs"
import { danger, markdown, message, warn } from "danger"

interface Sizes {
    downloadKB: number
    installKB: number
}

interface IPhoneVariant extends Sizes {
    model: string
    osVersion: string
}

interface SizeComparison {
    label: string
    model?: string
    current?: Sizes
    baseline?: Sizes
}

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
    universal: Sizes
    iphones: IPhoneVariant[]
}

const fullSha = /^[a-f0-9]{40}$/
const bytesPerKilobyte = 1_000
const kilobytesPerMegabyte = 1_000
const megabyteDigits = { minimumFractionDigits: 1, maximumFractionDigits: 1 }
const megabyteFormat = new Intl.NumberFormat("en-US", megabyteDigits)
const signedMegabyteFormat = new Intl.NumberFormat("en-US", { ...megabyteDigits, signDisplay: "exceptZero" })
const commentMarker = "DangerID: danger-id-ios-app-size;"

function validSizes(sizes: Sizes | undefined): boolean {
    return !!sizes && Number.isSafeInteger(sizes.downloadKB) && sizes.downloadKB > 0 &&
        Number.isSafeInteger(sizes.installKB) && sizes.installKB >= sizes.downloadKB
}

function variantKey(variant: IPhoneVariant): string {
    return `${variant.model}@${variant.osVersion}`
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
            validSizes(report.universal) &&
            Array.isArray(report.iphones) && report.iphones.length > 0 &&
            report.iphones.every(variant => validSizes(variant) &&
                typeof variant.model === "string" && /^iPhone\d+,\d+$/.test(variant.model) &&
                typeof variant.osVersion === "string" && /^\d+(\.\d+)*$/.test(variant.osVersion)) &&
            new Set(report.iphones.map(variantKey)).size === report.iphones.length) {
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

function formatSize(size: number | undefined): string {
    return size === undefined ? "—" : `${megabyteFormat.format(size / kilobytesPerMegabyte)} MB`
}

function iphoneLabel(variant: IPhoneVariant): string {
    return `\`${variant.model}\` (iOS ${variant.osVersion})`
}

function absoluteSizes(report: SizeReport): string {
    const sizeRow = (label: string, sizes: Sizes) =>
        `| ${label} | ${formatSize(sizes.downloadKB)} | ${formatSize(sizes.installKB)} |`
    return [
        `Xcode estimates for Release build \`${report.sha.slice(0, 7)}\`.`,
        "",
        "| Variant | Estimated download | Estimated install |",
        "| --- | ---: | ---: |",
        sizeRow("Universal", report.universal),
        ...report.iphones.map(variant => sizeRow(iphoneLabel(variant), variant)),
    ].join("\n")
}

function compareSizes(current: SizeReport, baseline: SizeReport): SizeComparison[] {
    const remaining = new Map(baseline.iphones.map(variant => [variantKey(variant), variant]))
    const iphones = current.iphones.map(variant => {
        const key = variantKey(variant)
        const baselineVariant = remaining.get(key)
        remaining.delete(key)
        return { label: iphoneLabel(variant), model: variant.model, current: variant, baseline: baselineVariant }
    })
    return [
        { label: "Universal", current: current.universal, baseline: baseline.universal },
        ...iphones,
        ...Array.from(remaining.values(), variant => ({ label: iphoneLabel(variant), model: variant.model, baseline: variant })),
    ]
}

function difference(current: number | undefined, base: number | undefined): number | undefined {
    return current !== undefined && base !== undefined ? current - base : undefined
}

function comparisonRow(label: string, base: number | undefined, current: number | undefined, threshold?: number): string {
    const delta = difference(current, base)
    const change = delta === undefined ? "—" : signedMegabyteFormat.format(delta / kilobytesPerMegabyte)
    const emphasized = threshold !== undefined && delta !== undefined && delta > threshold ? `**${change}**` : change
    return `| ${label} | ${formatSize(base)} | ${formatSize(current)} | ${emphasized} |`
}

function comparisonTable(comparisons: SizeComparison[], threshold?: number): string {
    return [
        "| Measurement | Main branch size | PR size | Change (MB) |",
        "| --- | ---: | ---: | ---: |",
        ...comparisons.map(({ label, baseline, current }) => [
            comparisonRow(`${label} download`, baseline?.downloadKB, current?.downloadKB, threshold),
            comparisonRow(`${label} install`, baseline?.installKB, current?.installKB),
        ].join("\n")),
    ].join("\n")
}

function comparisonHeading(current: SizeReport, baseline: SizeReport, baseSha: string): string {
    const source = baseline.sha === baseSha
        ? ""
        : ` The cached measurement is from equivalent ancestor \`${baseline.sha.slice(0, 7)}\`.`
    return `Device Release build \`${current.sha.slice(0, 7)}\` compared with base \`${baseSha.slice(0, 7)}\`.${source}`
}

function comparisonComment(heading: string, comparisons: SizeComparison[], model: string, threshold: number): string {
    const [universal, ...iphones] = comparisons
    const reference = iphones.find(variant => variant.model === model && variant.baseline && variant.current)
    const preferred = reference ? [universal, reference] : [universal]
    const otherIPhones = iphones.filter(variant => variant !== reference)
    const tables = [comparisonTable(preferred, threshold)]
    if (otherIPhones.length > 0) {
        tables.push(`<details>\n<summary>Other iPhone variants</summary>\n\n${comparisonTable(otherIPhones, threshold)}\n\n</details>`)
    }
    return [heading, ...tables].join("\n\n")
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

    const comparisons = compareSizes(current, baseline)
    const heading = comparisonHeading(current, baseline, baseSha)
    const threshold = sizeThreshold()
    summary(`${heading}\n\n${comparisonTable(comparisons, threshold)}`)
    if (threshold === undefined) return

    const increases = comparisons.filter(({ current, baseline }) => {
        const delta = difference(current?.downloadKB, baseline?.downloadKB)
        return delta !== undefined && delta > threshold
    })
    if (increases.length > 0) {
        const thresholdMegabytes = megabyteFormat.format(threshold / kilobytesPerMegabyte)
        const affected = increases.length === 1 ? increases[0].label : `${increases.length} variants`
        warn(`The estimated iOS Release download size grew by over ${thresholdMegabytes} MB for ${affected}.`)
    } else if (await hasSizeComment()) {
        message("The estimated iOS Release download size warning is resolved.")
    } else {
        return
    }

    const comparison = comparisonComment(heading, comparisons, current.build.deviceModel, threshold)
    const runURL = process.env.IOS_SIZE_RUN_URL
    markdown(runURL ? `${comparison}\n\n[Build details](${runURL})` : comparison)
}
