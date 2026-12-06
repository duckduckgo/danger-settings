import { markdown, warn } from "danger"

export default () => {
    if (process.env.IOS_SIZE_ALERT !== "true") return

    warn("The iOS Release app bundle grew by at least the configured threshold.")

    const report = process.env.IOS_SIZE_REPORT
    const runURL = process.env.IOS_SIZE_RUN_URL
    const details = [report, runURL && `[Build details](${runURL})`].filter(Boolean).join("\n\n")
    if (details) markdown(details)
}
