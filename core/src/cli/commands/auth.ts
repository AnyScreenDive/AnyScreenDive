import { parseArgs } from "node:util";
import { MIN_PASSWORD_LENGTH, PasswordStore, PasswordStoreError } from "../../server/password-store.ts";
import { CliExitError, EXIT_ERROR, EXIT_USAGE, emitResult, type CliContext } from "../cli-io.ts";

function promptHiddenPassword(promptText: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== "function") {
      reject(new CliExitError(EXIT_USAGE, "Pass --password <pw> or set ANYSCREENDIVE_PASSWORD in non-TTY mode."));
      return;
    }
    process.stderr.write(promptText);
    const stdin = process.stdin;
    const prevRaw = stdin.isRaw;
    let buf = "";

    const cleanup = () => {
      stdin.off("data", onData);
      try {
        stdin.setRawMode(Boolean(prevRaw));
      } catch {
        // ignore
      }
      stdin.pause();
    };

    const onData = (chunk: Buffer) => {
      const str = chunk.toString("utf8");
      for (const ch of str) {
        if (ch === "\r" || ch === "\n") {
          process.stderr.write("\n");
          cleanup();
          resolve(buf);
          return;
        }
        if (ch === "\u0003") {
          process.stderr.write("\n");
          cleanup();
          reject(new CliExitError(EXIT_ERROR, "Aborted."));
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          buf = buf.slice(0, -1);
          continue;
        }
        if (ch >= " ") buf += ch;
      }
    };

    stdin.resume();
    stdin.setRawMode(true);
    stdin.on("data", onData);
  });
}

export async function runAuthCommand(args: string[], ctx: CliContext): Promise<void> {
  const sub = args[0] ?? "";
  const rest = args.slice(1);
  const store = new PasswordStore(ctx.configDir);

  if (sub === "reset-password") {
    const parsed = parseArgs({
      args: rest,
      strict: true,
      options: { json: { type: "boolean", default: false } },
    });
    const asJson = Boolean(parsed.values.json);
    await store.resetPassword();
    emitResult(
      ctx,
      asJson,
      { ok: true, passwordConfigured: false, filePath: store.filePath },
      () => [
        "Remote access passcode cleared.",
        "Next remote HTTPS visit will prompt to set up a new passcode.",
      ],
    );
    return;
  }

  if (sub === "set-password") {
    const parsed = parseArgs({
      args: rest,
      strict: true,
      options: {
        password: { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
    const asJson = Boolean(parsed.values.json);
    let pw = parsed.values.password ?? ctx.env.ANYSCREENDIVE_PASSWORD;
    if (pw === undefined) {
      if (!process.stdin.isTTY) {
        throw new CliExitError(
          EXIT_USAGE,
          "Provide --password <pw> or set ANYSCREENDIVE_PASSWORD when running non-interactively.",
        );
      }
      const first = await promptHiddenPassword(`Enter new remote passcode (min ${MIN_PASSWORD_LENGTH} chars): `);
      const confirm = await promptHiddenPassword("Confirm new remote passcode: ");
      if (first !== confirm) {
        throw new CliExitError(EXIT_USAGE, "Passcodes do not match.");
      }
      pw = first;
    }
    try {
      await store.setPasswordForce(pw);
    } catch (err) {
      if (err instanceof PasswordStoreError) {
        throw new CliExitError(EXIT_USAGE, err.message);
      }
      throw err;
    }
    emitResult(
      ctx,
      asJson,
      { ok: true, passwordConfigured: true, filePath: store.filePath },
      () => "Remote access passcode updated.",
    );
    return;
  }

  throw new CliExitError(
    EXIT_USAGE,
    "Usage: anyscreendive auth <reset-password | set-password [--password <pw>]> [--json]",
  );
}
