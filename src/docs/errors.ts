/** Raised when a config file we would write to is unreadable or structurally unsafe to merge into. */
export class DocsConfigError extends Error {
  readonly file: string;

  constructor(file: string, message: string) {
    super(`${file}: ${message}`);
    this.name = "DocsConfigError";
    this.file = file;
  }
}
