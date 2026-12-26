import { fileURLToPath } from 'node:url';

/** The entry script named by direct-form commands. */
export const CAS_ENTRY = fileURLToPath(new URL('../../cas.mjs', import.meta.url));

/** The values of the direct-form matrix operation option. */
export const MATRIX_OPERATIONS = Object.freeze(['value', 'det', 'inverse', 'transpose', 'rank', 'rref', 'nullspace', 'eigenvalues', 'eigenvectors', 'charpoly', 'solve']);

/** One direct-form invocation per calculation, before the hook adds its mark. */
export const DIRECT_EXAMPLES = Object.freeze({
  simplify: "'(x^2 - 1)/(x - 1)'",
  expand: "'(x + 1)^2'",
  factor: "'x^2 - 1'",
  solve: "'x^2 = 4' --variables 'x'",
  differentiate: "'x^3' --variable 'x' --order '2'",
  integrate: "'x' --variable 'x' --lower '0' --upper '1'",
  limit: "'sin(x)/x' --variable 'x' --to '0'",
  series: "'exp(x)' --variable 'x' --at '0' --order '4'",
  matrix: "'[[2, 1], [1, 3]]' --operation 'det'",
  evaluate: "'sqrt(2)' --digits '12'",
  equal: "'(x + 1)^2' 'x^2 + 2*x + 1'",
});

/** Show a call using the real entry path when it can be put in plain single quotes. */
export function exampleCall(name, argumentsText = DIRECT_EXAMPLES[name]) {
  if (/['"\u2018-\u201e]/.test(CAS_ENTRY)) return "Use `run --file` because the plugin path contains a quote.";
  return `node '${CAS_ENTRY}' ${name} ${argumentsText}`;
}
