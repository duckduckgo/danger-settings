jest.mock("danger", () => jest.fn())
import danger from 'danger'
const dm = danger as any;

import { maestroChanges } from '../org/allPRs'

beforeEach(() => {
    dm.warn = jest.fn();
    dm.fail = jest.fn();
    dm.danger = {
        github: { thisPR: { repo: "apple-browsers" } },
        git: { created_files: [], modified_files: [], deleted_files: [] }
    };
})

describe("maestroChanges", () => {
    it("warns once for additions and edits, including rename destinations", async () => {
        dm.danger.git.created_files = [".maestro/new-flow.yaml"];
        dm.danger.git.modified_files = [".maestro/updated-flow.yaml", ".maestro/renamed-flow.yaml"];

        await maestroChanges();

        expect(dm.warn).toHaveBeenCalledTimes(1);
        expect(dm.warn).toHaveBeenCalledWith(expect.stringContaining("iOS/UITests/"));
        expect(dm.fail).not.toHaveBeenCalled();
    })

    it.each(["created_files", "modified_files"])("warns when only %s matches", async fileList => {
        dm.danger.git[fileList] = [".maestro/flow.yaml"];

        await maestroChanges();

        expect(dm.warn).toHaveBeenCalledTimes(1);
    })

    it("ignores deletions and paths outside root .maestro/", async () => {
        dm.danger.git.deleted_files = [".maestro/deleted-flow.yaml"];
        dm.danger.git.created_files = [".maestro-backup/flow.yaml", "docs/.maestro/flow.yaml"];
        dm.danger.git.modified_files = ["docs/renamed-flow.yaml"];

        await maestroChanges();

        expect(dm.warn).not.toHaveBeenCalled();
    })

    it("ignores Maestro changes in other repositories", async () => {
        dm.danger.github.thisPR.repo = "other-repo";
        dm.danger.git.created_files = [".maestro/flow.yaml"];

        await maestroChanges();

        expect(dm.warn).not.toHaveBeenCalled();
    })
})
