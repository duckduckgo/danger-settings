jest.mock("danger", () => ({ markdown: jest.fn(), warn: jest.fn() }))

import { markdown, warn } from "danger"
import iosAppSize from "../org/iosAppSize"

const report = "| Metric | Change |\n| --- | --- |\n| App bundle | +1,024 KB |"
const runURL = "https://github.com/duckduckgo/apple-browsers/actions/runs/123"
const originalEnvironment = process.env

beforeEach(() => {
    process.env = {
        ...originalEnvironment,
        IOS_SIZE_REPORT: report,
        IOS_SIZE_RUN_URL: runURL,
    }
    jest.clearAllMocks()
})

afterEach(() => {
    process.env = originalEnvironment
})

it("warns and includes the size report and build link for an alert", () => {
    process.env.IOS_SIZE_ALERT = "true"

    iosAppSize()

    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith("The iOS Release app bundle grew by at least the configured threshold.")
    expect(markdown).toHaveBeenCalledWith(`${report}\n\n[Build details](${runURL})`)
})

it.each(["false", undefined])("leaves no Danger feedback when the alert is %s", alert => {
    if (alert === undefined) {
        delete process.env.IOS_SIZE_ALERT
    } else {
        process.env.IOS_SIZE_ALERT = alert
    }

    iosAppSize()

    expect(warn).not.toHaveBeenCalled()
    expect(markdown).not.toHaveBeenCalled()
})
