import { list } from "postcss";
import { readStyles } from "./source-styles.mjs";

const allowed = new Set(["opacity", "transform"]);

export function motionProblems(styles) {
  const failures = [];
  for (const { path, root } of styles) {
    root.walkDecls(/^(transition|animation)$/i, decl => {
      const location = `${path}:${decl.source.start.line}`;
      const kind = decl.prop.toLowerCase();
      for (const item of list.comma(decl.value)) {
        if (item === "none") continue;
        if (!/var\(\s*--motion-duration-/.test(item)) {
          failures.push(`${location} ${kind} must use a shared motion duration token`);
        }
        if (kind === "transition") {
          const property = list.space(item)[0];
          // Visibility can switch discretely after a fade, never interpolate.
          if (/^visibility\s+0s\s+linear\s+var\(--motion-duration-[\w-]+\)$/.test(item)) continue;
          if (!allowed.has(property)) {
            failures.push(`${location} transition animates disallowed property '${property}'`);
          }
        }
      }
    });

    root.walkAtRules(/^keyframes$/i, rule => {
      rule.walkDecls(decl => {
        if (!allowed.has(decl.prop)) {
          failures.push(`${path}:${decl.source.start.line} @keyframes ${rule.params} animates disallowed property '${decl.prop}'`);
        }
      });
    });
  }
  return failures;
}

if (import.meta.main) {
  const styles = readStyles();
  const failures = motionProblems(styles);
  if (failures.length) {
    console.error(failures.join("\n"));
    process.exitCode = 1;
  } else {
    console.log(`Motion contract verified: shared durations and compositor-only properties in ${styles.length} stylesheets.`);
  }
}
