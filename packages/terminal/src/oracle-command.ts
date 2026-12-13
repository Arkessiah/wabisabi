/**
 * `wabisabi oracle <question>`: ask Substratum's Oracle and print the
 * reasoned answer with every model's tokens and cost.
 */
import chalk from "chalk";
import {
  askOracle,
  formatOracleAnswer,
  formatProgress,
  formatUsageTable,
  OracleError,
} from "./clients/oracle-client.js";

export interface OracleCommandOptions {
  models?: string;
  aggregator?: string;
  maxTokens?: number;
  detail?: boolean;
}

/** Comma-separated list → models, without blanks. */
export function parseModels(raw: string | undefined): string[] | undefined {
  const list = (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return list.length ? list : undefined;
}

/** Runs the command; returns the process exit code. */
export async function runOracleCommand(question: string, opts: OracleCommandOptions): Promise<number> {
  if (!question.trim()) {
    console.error(chalk.red("❌ Ask a question: wabisabi oracle \"...\""));
    return 1;
  }
  try {
    const answer = await askOracle(
      question,
      { models: parseModels(opts.models), aggregator: opts.aggregator, maxTokens: opts.maxTokens },
      (e) => {
        if (e.type === "start") {
          console.log(chalk.dim(`🔮 Asking ${e.models.join(", ")}; synthesis by ${e.aggregator}...`));
        } else {
          console.log(formatProgress(e.run));
        }
      },
    );
    console.log("\n" + formatOracleAnswer(answer, { detail: opts.detail }));
    return 0;
  } catch (e) {
    if (!(e instanceof OracleError)) throw e;
    console.error(chalk.red(`\n❌ ${e.message}`));
    if (e.status === 401) console.error("   Run: wabisabi login");
    // The run happened: show what it spent even though there is no answer.
    if (e.answer) console.error("\n" + formatUsageTable(e.answer));
    return 1;
  }
}
