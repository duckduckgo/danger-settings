jest.mock("danger", () => jest.fn())
jest.mock("child_process", () => ({ execFileSync: jest.fn(() => "") }))
import danger from "danger"
import run from "../org/allPRs"

const dm = danger as any

it("shares Swift patches across checks and reads fresh changes on the next run", async () => {
    const structuredDiffForFile = jest.fn(file => file === "Binary.swift" ? null : {
        chunks: [
            { changes: [{ type: "del", content: "-struct Moved: Error {}" }] },
            { changes: [
                { type: "normal", content: " static let shared = Example()" },
                { type: "add", content: "+struct Moved: Error {}" },
                { type: "add", content: "+@UserDefaultsWrapper" }
            ] }
        ]
    })
    const diffForFile = jest.fn()
    dm.danger = {
        git: {
            modified_files: ["Example.swift", "Binary.swift"], created_files: [], deleted_files: [],
            structuredDiffForFile, diffForFile
        },
        github: {
            thisPR: { repo: "apple-browsers" },
            pr: { base: { ref: "main" }, head: { ref: "feature" }, body: "Asana: https://app.asana.com/0/123/456" }
        }
    }
    dm.fail = jest.fn()
    dm.warn = jest.fn()

    await run()

    expect(structuredDiffForFile.mock.calls).toEqual([["Example.swift"], ["Binary.swift"]])
    expect(diffForFile).not.toHaveBeenCalled()
    expect(dm.fail).toHaveBeenCalledTimes(1)
    expect(dm.fail).toHaveBeenCalledWith(expect.stringContaining("@UserDefaultsWrapper"))
    expect(dm.warn).not.toHaveBeenCalledWith(expect.stringContaining("DDGError"))

    structuredDiffForFile.mockReturnValue(null)
    dm.fail.mockClear()
    await run()

    expect(structuredDiffForFile).toHaveBeenCalledTimes(4)
    expect(dm.fail).not.toHaveBeenCalled()
})
