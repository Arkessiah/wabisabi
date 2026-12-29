/** Ask for a secret without showing it. Piped input works too: `… < file`. Null if cancelled. */
export async function askHidden(label: string): Promise<string | null> {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) return (await Bun.stdin.text()).trim();

  stdout.write(label);
  stdin.setRawMode(true);
  stdin.resume();
  return new Promise((resolve) => {
    let value = "";
    const finish = (result: string | null) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write("\n");
      resolve(result);
    };
    const onData = (chunk: Buffer | string) => {
      // A paste arrives in one chunk, sometimes between bracketed-paste marks and with its Enter.
      for (const char of chunk.toString().replace(/\x1b\[20[01]~/g, "")) {
        if (char === "\r" || char === "\n") return finish(value);
        if (char === "\x03" || char === "\x1b") return finish(null);
        if (char === "\x7f" || char === "\b") value = value.slice(0, -1);
        else value += char;
      }
    };
    stdin.on("data", onData);
  });
}
