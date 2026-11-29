// Run trusted code even when Implementation fails; include commits since its base.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
const [base, output] = process.argv.slice(2);
if (!/^[a-f0-9]{40}$/.test(base ?? "") || !output) throw new Error("Invalid patch export settings.");
const git = (...args) => execFileSync("git", args, { maxBuffer: 50 * 1024 * 1024 });
git("add", "--intent-to-add", "--all");
writeFileSync(output, git("diff", "--binary", "--no-ext-diff", "--no-textconv", base, "--"));
