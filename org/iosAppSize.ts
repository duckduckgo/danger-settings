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
    device?: { model: string; versions: string[] }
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
const resolvedMessage = "The estimated iOS Release download size warning is resolved."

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

function sizeThreshold(value: string | undefined): number | undefined {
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

function iphoneDevice(variant: IPhoneVariant) {
    return { model: variant.model, versions: [variant.osVersion] }
}

function variantLabel(comparison: SizeComparison): string {
    const { device } = comparison
    return device ? `\`${device.model}\` (iOS ${device.versions.join(", ")})` : "Universal"
}

function groupIdenticalVariants<T extends SizeComparison>(comparisons: T[]): T[] {
    const groups = new Map<string, T>()
    for (const comparison of comparisons) {
        const { device, baseline, current } = comparison
        if (!device) {
            groups.set("Universal", comparison)
            continue
        }
        const key = JSON.stringify([
            device.model, baseline?.downloadKB, baseline?.installKB, current?.downloadKB, current?.installKB,
        ])
        const group = groups.get(key)
        if (group?.device) {
            group.device.versions.push(...device.versions)
        } else {
            groups.set(key, { ...comparison, device: { ...device, versions: [...device.versions] } })
        }
    }
    return Array.from(groups.values())
}

function absoluteSizes(report: SizeReport): string {
    const variants = groupIdenticalVariants([
        { current: report.universal },
        ...report.iphones.map(variant => ({ device: iphoneDevice(variant), current: variant })),
    ])
    return [
        `Xcode estimates for Release build \`${report.sha.slice(0, 7)}\`.`,
        "",
        "| Variant | Estimated download | Estimated install |",
        "| --- | ---: | ---: |",
        ...variants.map(variant =>
            `| ${variantLabel(variant)} | ${formatSize(variant.current.downloadKB)} | ${formatSize(variant.current.installKB)} |`),
    ].join("\n")
}

function compareSizes(current: SizeReport, baseline: SizeReport): SizeComparison[] {
    const remaining = new Map(baseline.iphones.map(variant => [variantKey(variant), variant]))
    const iphones = current.iphones.map(variant => {
        const key = variantKey(variant)
        const baselineVariant = remaining.get(key)
        remaining.delete(key)
        return { device: iphoneDevice(variant), current: variant, baseline: baselineVariant }
    })
    return [
        { current: current.universal, baseline: baseline.universal },
        ...iphones,
        ...Array.from(remaining.values(), variant => ({ device: iphoneDevice(variant), baseline: variant })),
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
        ...comparisons.map(comparison => {
            const { baseline, current } = comparison
            const label = variantLabel(comparison)
            return [
                comparisonRow(`${label} download`, baseline?.downloadKB, current?.downloadKB, threshold),
                comparisonRow(`${label} install`, baseline?.installKB, current?.installKB),
            ].join("\n")
        }),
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
    const reference = iphones.filter(variant => variant.device?.model === model)
    const otherIPhones = iphones.filter(variant => variant.device?.model !== model)
    const tables = [comparisonTable([universal, ...reference], threshold)]
    if (otherIPhones.length > 0) {
        tables.push(`<details>\n<summary>Other iPhone variants</summary>\n\n${comparisonTable(otherIPhones, threshold)}\n\n</details>`)
    }
    return [heading, ...tables].join("\n\n")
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
        writeSummary("No valid iOS Release device size estimate was available for this build.")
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
        writeSummary(`${absoluteSizes(current)}\n\nBase commit \`${baseSha.slice(0, 7)}\`. The cached measurement uses a different device model or build toolchain.`)
        return
    }

    const comparisons = compareSizes(current, baseline)
    const grouped = groupIdenticalVariants(comparisons)
    const heading = comparisonHeading(current, baseline, baseSha)
    writeSummary(`${heading}\n\n${comparisonTable(grouped, threshold)}`)
    if (threshold === undefined) return

    let largestIncrease = threshold
    let affected: SizeComparison | undefined
    for (const comparison of comparisons) {
        const delta = difference(comparison.current?.downloadKB, comparison.baseline?.downloadKB)
        if (delta !== undefined && delta > largestIncrease) {
            largestIncrease = delta
            affected = comparison
        }
    }
    if (!affected) {
        if (await hasActiveSizeWarning()) message(resolvedMessage)
        return
    }

    const variant = affected.device ? `\`${affected.device.model}\`` : "Universal"
    warn(`The estimated iOS Release download size grew by over ${formatSize(threshold)}. The largest increase was ${formatSize(largestIncrease)} for ${variant}.`)
    const comparison = comparisonComment(heading, grouped, current.build.deviceModel, threshold)
    const runURL = process.env.IOS_SIZE_RUN_URL
    markdown(runURL ? `${comparison}\n\n[Build details](${runURL})` : comparison)
}
