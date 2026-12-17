/**
 * @purpose Public config barrel re-exporting pure schema validation and TOCTOU-safe config bootstrap/IO.
 * @rationale Preserves clean single-import ergonomics across plugin, CLI, index, and tests after splitting validation and I/O modules.
 */

export { loadOrBootstrapConfig, writeConfigTemplateAtomic } from "./config-io.js";
export {
  cloneDefaultConfig,
  parseSafeJsonObject,
  validateConfigText,
  validateEndpoint,
} from "./config-validate.js";
