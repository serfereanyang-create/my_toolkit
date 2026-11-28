import { access, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createDefaultToolRegistry } from '../tools/index.js';
import { isAutoAllowedCommand, isAutoAllowedWrite, isBlockedCommand, isInsideWorkspace } from '../safety/policy.js';
import { createMockProvider } from '../providers/mock.js';

export type AuditResult = {
  total: number;
  passed: number;
  failures: string[];
};

type AuditOptions = {
  print?: boolean;
};

type Check = {
  name: string;
  run: () => boolean | Promise<boolean>;
};

export async function runAuditChecks(root = process.cwd(), options: AuditOptions = { print: true }): Promise<AuditResult> {
  const checks = buildChecks(root);
  const failures: string[] = [];
  for (const check of checks) {
    try {
      const ok = await check.run();
      if (!ok) failures.push(check.name);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${check.name}: ${message}`);
    }
  }
  const result = { total: checks.length, passed: checks.length - failures.length, failures };
  if (options.print !== false) {
    process.stdout.write(`audit checks: ${result.passed}/${result.total} passed\n`);
    if (failures.length > 0) {
      process.stdout.write(failures.map((failure) => `FAIL ${failure}`).join('\n') + '\n');
    }
  }
  return result;
}

function buildChecks(root: string): Check[] {
  const checks: Check[] = [];
  const file = (path: string) => join(root, path);
  const exists = async (path: string) => access(file(path)).then(() => true, () => false);
  const text = async (path: string) => readFile(file(path), 'utf8');
  const contains = async (path: string, needle: string) => (await text(path)).includes(needle);

  const requiredFiles = [
    'package.json',
    'tsconfig.json',
    'README.md',
    'docs/capability-matrix.md',
    'src/index.ts',
    'src/runtime/createRuntime.ts',
    'src/cli/args.ts',
    'src/cli/completion.ts',
    'src/cli/doctor.ts',
    'src/cli/commands.ts',
    'src/cli/desktopBridge.ts',
    'src/cli/repl.ts',
    'src/ui/terminal.ts',
    'src/agent/agent.ts',
    'src/agent/context.ts',
    'src/agent/contextBudget.ts',
    'src/agent/fallback.ts',
    'src/agent/toolStrategy.ts',
    'src/agent/commandExtract/types.ts',
    'src/agent/commandExtract/extract.ts',
    'src/agent/commandExtract/plan.ts',
    'src/agent/commandExtract/format.ts',
    'src/agent/commandExtract/execute.ts',
    'src/agent/commandExtract/index.ts',
    'src/providers/types.ts',
    'src/providers/mock.ts',
    'src/providers/openai.ts',
    'src/providers/anthropic.ts',
    'src/providers/protocol.ts',
    'src/providers/index.ts',
    'src/tools/types.ts',
    'src/tools/activity.ts',
    'src/tools/registry.ts',
    'src/tools/files.ts',
    'src/tools/git.ts',
    'src/tools/growth.ts',
    'src/tools/search.ts',
    'src/tools/shell.ts',
    'src/tools/docx.ts',
    'src/tools/disk.ts',
    'src/tools/environment.ts',
    'src/tools/rename.ts',
    'src/tools/patch.ts',
    'src/tools/process.ts',
    'src/tools/projectIndex.ts',
    'src/tools/index.ts',
    'src/guard/types.ts',
    'src/guard/lazyDevGuard.ts',
    'src/guard/rules.ts',
    'src/guard/domainRegistry.ts',
    'src/session/checkpoint.ts',
    'src/session/store.ts',
    'src/tasks/types.ts',
    'src/tasks/store.ts',
    'src/tasks/planner.ts',
    'src/tasks/runtime.ts',
    'src/tasks/completion.ts',
    'src/tasks/verify.ts',
    'src/nav/types.ts',
    'src/nav/ignore.ts',
    'src/nav/extract.ts',
    'src/nav/store.ts',
    'src/nav/query.ts',
    'src/tools/nav.ts',
    'src/memory/types.ts',
    'src/memory/store.ts',
    'src/memory/extract.ts',
    'src/memory/select.ts',
    'src/memory/format.ts',
    'src/memory/record.ts',
    'src/git-safety/types.ts',
    'src/git-safety/git.ts',
    'src/git-safety/audit.ts',
    'src/git-safety/repository.ts',
    'src/git-safety/snapshot.ts',
    'src/git-safety/diff.ts',
    'src/git-safety/service.ts',
    'src/git-safety/rollback.ts',
    'src/git-safety/publisher.ts',
    'src/git-safety/format.ts',
    'src/git-safety/workflow.ts',
    'src/config/config.ts',
    'src/config/types.ts',
    'src/hooks/hooks.ts',
    'src/plugins/manifest.ts',
    'src/plugins/loader.ts',
    'src/mcp/types.ts',
    'src/mcp/config.ts',
    'src/mcp/framing.ts',
    'src/mcp/client.ts',
    'src/mcp/bridge.ts',
    'src/mcp/manager.ts',
    'src/safety/policy.ts',
    'src/safety/commandAnalysis.ts',
    'src/safety/commandJobs.ts',
    'src/safety/network.ts',
    'src/safety/autoReview.ts',
    'src/safety/promptInjection.ts',
    'src/safety/sandbox.ts',
    'src/review/reviewer.ts',
    'src/audit/checks.ts',
    'tests/cli-process.test.ts',
    'tests/activity.test.ts',
    'tests/config.test.ts',
    'tests/context.test.ts',
    'tests/context-budget.test.ts',
    'tests/plugins.test.ts',
    'tests/mcp.test.ts',
    'tests/sandbox.test.ts',
    'tests/process.test.ts',
    'tests/smoke.test.ts',
    'tests/terminal-ui.test.ts',
    'tests/approval.test.ts',
    'tests/autonomy.test.ts',
    'tests/tool-strategy.test.ts',
    'tests/session.test.ts',
    'tests/docx.test.ts',
    'tests/disk.test.ts',
    'tests/environment.test.ts',
    'tests/growth.test.ts',
    'tests/rename.test.ts',
    'tests/checkpoint.test.ts',
    'tests/task-board.test.ts',
    'tests/task-verify.test.ts',
    'tests/nav.test.ts',
    'tests/project-memory.test.ts',
    'tests/git-safety.test.ts',
    'tests/git-rollback.test.ts',
    'tests/git-publisher.test.ts',
    'tests/git-workflow.test.ts',
    'tests/provider-tools.test.ts',
    'tests/provider-stream.test.ts',
    'tests/live-smoke.test.ts',
    'tests/command-extract.test.ts',
    'tests/audit.test.ts',
    'src/cli/liveSmoke.ts',
    'src/cli/liveSmokeMain.ts',
    'src/cli/input.ts',
    'src/cli/attachments.ts',
    'src/cli/limits.ts',
    'src/probe/cacheProbe.ts',
    'src/i18n/locale.ts',
    'src/i18n/messages.ts',
    'src/ui/markdown.ts',
    'tests/fixtures/mcp-echo-server.mjs',
    'tests/input-attachments.test.ts',
    'tests/read-paths.test.ts',
    'tests/sandbox-tiers.test.ts',
    'tests/approval-policy-bypass.test.ts',
    'tests/safety-parity.test.ts',
    'tests/cache-probe.test.ts',
    'tests/i18n.test.ts',
    'tests/markdown.test.ts',
    'tests/tool-scope.test.ts',
  ];
  requiredFiles.forEach((path) => checks.push({ name: `file exists: ${path}`, run: () => exists(path) }));

  const packageScripts = ['"build"', '"typecheck"', '"test"', '"smoke"', '"live-smoke"', '"audit:100"'];
  packageScripts.forEach((script) => checks.push({ name: `package script ${script}`, run: () => contains('package.json', script) }));

  const tsconfigNeedles = ['"strict": true', '"module": "NodeNext"', '"outDir": "dist"', '"types": ["node"]'];
  tsconfigNeedles.forEach((needle) => checks.push({ name: `tsconfig contains ${needle}`, run: () => contains('tsconfig.json', needle) }));

  const providerNeedles: Array<[string, string]> = [
    ['src/providers/types.ts', 'ProviderRequest'],
    ['src/providers/types.ts', 'ProviderResponse'],
    ['src/providers/types.ts', 'AgentAction'],
    ['src/providers/mock.ts', 'createMockProvider'],
    ['src/providers/mock.ts', 'AICODE_SMOKE_MULTI_TOOL'],
    ['src/providers/mock.ts', 'planNaturalLanguage'],
    ['src/providers/mock.ts', 'AICODE_NL_DRIVE'],
    ['src/providers/protocol.ts', 'buildToolSystemPrompt'],
    ['src/providers/protocol.ts', 'parseToolActions'],
    ['src/providers/protocol.ts', 'toOpenAITools'],
    ['src/providers/protocol.ts', 'parseOpenAIToolCalls'],
    ['src/providers/protocol.ts', 'toAnthropicTools'],
    ['src/providers/protocol.ts', 'parseAnthropicContentBlocks'],
    ['src/providers/protocol.ts', 'iterateSseDataLines'],
    ['src/providers/protocol.ts', 'fetchWithRetry'],
    ['src/providers/protocol.ts', 'create_docx'],
    ['src/providers/protocol.ts', 'Word document'],
    ['src/providers/protocol.ts', 'natural language'],
    ['src/providers/openai.ts', 'OPENAI_API_KEY'],
    ['src/providers/openai.ts', '/chat/completions'],
    ['src/providers/openai.ts', 'buildToolSystemPrompt'],
    ['src/providers/openai.ts', 'parseOpenAIToolCalls'],
    ['src/providers/openai.ts', 'tool_choice'],
    ['src/providers/openai.ts', 'stream'],
    ['src/providers/anthropic.ts', 'ANTHROPIC_API_KEY'],
    ['src/providers/anthropic.ts', '/messages'],
    ['src/providers/anthropic.ts', 'buildToolSystemPrompt'],
    ['src/providers/anthropic.ts', 'parseAnthropicContentBlocks'],
    ['src/providers/anthropic.ts', 'stream'],
    ['src/ui/terminal.ts', 'assistantDelta'],
    ['src/agent/agent.ts', 'onTextDelta'],
    ['src/providers/index.ts', 'createProvider'],
  ];
  providerNeedles.forEach(([path, needle]) => checks.push({ name: `provider ${path} contains ${needle}`, run: () => contains(path, needle) }));

  const registry = createDefaultToolRegistry();
  const expectedTools = ['analyze_complexity','analyze_coverage','analyze_dependencies','analyze_performance','append_file','apply_patch','audit_code_quality','base64_decode','base64_encode','base_convert','benchmark_file_function','build_code_graph','build_semantic_index','byte_size_format','cache_health','cache_probe','calculate','char_at','clamp_number','codebase_search','codegen_express_route','codegen_generate','codegen_generate_batch','codegen_interface','codegen_list_templates','codegen_react_component','common_prefix_text','common_suffix_text','convert_to_pdf','copy_file','count_files','count_substring','coverage_gate','create_docx','create_docx_table','create_pptx','create_xlsx','create_zip','csv_preview','csv_stats','csv_to_json','current_datetime','date_diff','dedupe_lines','delete_path','dependency_tree','detect_code_clones','detect_code_smells','detect_regression_from_history','diff_files','directory_depth_summary','directory_summary','discover_application','disk_growth','disk_info','docx_to_text','download_file','drop_lines','duplicate_filenames','duration_parse','edit_lines','env_contract','empty_dirs','env_get','environment_info','explain_code','extract_between','extract_matches','extract_method','extract_page_links','extract_zip','fetch_url','file_coverage','file_extensions_in_dir','file_info','filename_search','filter_lines','find_files','find_references','find_similar_code','find_symbol','first_nonempty_line','format_duration','format_json','generate_api_docs','generate_architecture_doc','generate_changelog','generate_coverage_badge','generate_function_test','generate_readme','generate_release_notes','generate_tests','git_add','git_blame','git_branch','git_checkout','git_cherry_pick','git_commit','git_diff','commit_lint','git_hotspots','git_diff_staged','git_fetch','git_init','git_log','git_merge','git_pull','git_reset','git_restore','git_show','git_stash','git_status','git_tag','glob_files','hash_text','head_tail','health_clear_history','health_report','health_snapshot','hidden_files','html_headings','html_links','html_metadata','html_to_text','http_post','image_aspect_ratio','image_batch_info','image_content_bounds','image_dominant_colors','image_info','image_transparency','impact_analysis','incremental_coverage','ini_parse','insert_docx_image','install_deps','join_text','json_keys','json_merge','json_to_csv','json_type_summary','largest_files','last_nonempty_line','line_contains','line_lengths','line_numbers','line_prefix','line_suffix','linear_interpolate','lockfile_diff','lint','list_chunk','list_contains','list_count','list_diff','list_dirs','list_files','list_flatten','list_frequency','list_index_of','list_intersect','list_join','list_reverse','list_scripts','list_slice','list_sort','list_tree','list_union','list_unique','list_zip','list_zip_pairs','longest_line','make_dir','memory_audit','memory_digest','memory_list','memory_read','memory_write','markdown_code_blocks','markdown_links','markdown_outline','markdown_to_html','nearest_ancestor_with','nth_line','number_abs','number_average','number_compare','number_cumsum','number_histogram','number_median','number_min_max','number_modulo','number_percentile','number_product','number_range_check','number_scale','number_sign','number_sort','number_stats','number_sum','number_unique','outdated_deps','parse_byte_size','parse_url','path_ancestors','path_basename','path_change_ext','path_common_prefix','path_compare','path_depth','path_dirname','path_exists','path_extname','path_is_absolute','path_join','path_matches_glob','path_normalize','path_parent','path_parts','path_relative','path_stem','pdf_to_text','percentage_change','percentage_of','performance_suggestions','poll_command','process_memory','project_index','project_status','properties_parse','quality_gate_check','quality_gate_list','quality_gate_run','quality_history','query_call_graph','audit_dependencies','complexity_hotspots','find_unused_exports','todo_report','detect_import_cycles','predict_merge_conflicts','function_signature_report','naming_check','find_unused_imports','generate_eslint_config','class_metrics','comment_density','ts_migration_status','detect_duplicate_deps','workspace_affected','workspace_list','workspace_deps_check','workspace_graph','workspace_filter','workspace_run','workspace_run_diff','apply_unified_diff','lang_histogram','git_quality','scaffold_list','openapi_ts','scaffold_project','workspace_run_history','scan_licenses','scan_hardcoded_text','review_loop','review_pr','suggest_reviewers','test_generate','test_fix','query_type_relations','generate_pr_description','quick_security_check','ratio_simplify','read_csv','read_file','read_json','read_lines','read_many_files','recent_activity','recent_files','recommend_version','refactor_preview','rename_file','rename_symbol','replace_text','repo_map','reverse_text','review_checklist','review_code','round_number','rtf_to_text','run_command','run_script','run_tests','scan_security','search_text','semantic_index_stats','session_title_suggest','session_analytics','reflection_list','reflection_forget','skill_list','skill_show','semantic_search','sequence_generate','shortest_line','sibling_files','sort_lines','spawn_subagent','split_text','strip_empty_lines','structure_audit','suggest_improvements','suggest_quick_wins','take_lines','text_case','text_compare','text_contains','text_ends_with','text_equals','text_frequency','text_index_of','text_is_empty','text_length','text_pad','text_remove_prefix','text_remove_suffix','text_repeat','text_repeat_lines','text_slice','text_slugify','text_starts_with','text_surround','text_truncate','text_unwrap','text_wrap','toml_parse','trim_text','ts_exact_references','ts_goto_definition','ts_hover','typecheck','url_decode','url_encode','uuid_generate','version_bump','web_search','which_command','word_count','workflow_analyze_impact','workflow_create','workflow_execute','workflow_list','workflow_list_templates','workflow_performance_report','workflow_resume','write_csv','write_file','write_json','xml_query','xml_summary','xml_to_text','yaml_keys','yaml_parse','yaml_query','yaml_stringify','zip_summary'];
  expectedTools.forEach((tool) => checks.push({ name: `tool registered: ${tool}`, run: () => registry.get(tool) !== undefined }));
  checks.push({ name: 'tool specs match tool count', run: () => registry.specs().length === expectedTools.length });
  checks.push({ name: 'tool names are unique', run: () => new Set(registry.list().map((tool) => tool.name)).size === registry.list().length });
  checks.push({ name: 'read tools exist', run: () => registry.list().filter((tool) => tool.risk === 'read').length >= 4 });
  checks.push({ name: 'write tools exist', run: () => registry.list().filter((tool) => tool.risk === 'write').length >= 2 });
  checks.push({ name: 'shell tool exists', run: () => registry.list().some((tool) => tool.risk === 'shell') });

  // A checkpoint is taken before the write; the edit only counts once the write
  // landed (checkpoint.confirm). A tool that checkpoints without confirming
  // silently disappears from the global edit record, which no unit test would
  // notice — so the pairing is checked statically here.
  const checkpointedTools = [
    'src/tools/csv.ts', 'src/tools/datatools2.ts', 'src/tools/docx-image.ts', 'src/tools/docx-table.ts',
    'src/tools/docx.ts', 'src/tools/files.ts', 'src/tools/fsextra.ts', 'src/tools/patch.ts',
    'src/tools/pdf-convert.ts', 'src/tools/pptx.ts', 'src/tools/rename.ts', 'src/tools/sysextra.ts',
    'src/tools/web.ts', 'src/tools/xlsx.ts', 'src/tools/zip.ts', 'src/workspace/unifiedPatchTool.ts',
  ];
  for (const path of checkpointedTools) {
    checks.push({
      name: `checkpoint is confirmed after the write: ${path}`,
      run: async () => {
        const source = await text(path);
        const start = source.match(/\.beforeWrite\(|\.beforeRename\(/g)?.length ?? 0;
        const confirmed = source.match(/\.confirm\(/g)?.length ?? 0;
        return start > 0 && confirmed >= start;
      },
    });
  }

  // Every store that rewrites a whole file has to replace it atomically, and
  // the ones that edit it read-modify-write have to serialise that too: an
  // in-place rewrite loses the file on a crash, and a batch of parallel tool
  // calls loses every edit but the last.
  const wholeFileStores: Array<[string, boolean]> = [
    ['src/session/checkpoint.ts', true],
    ['src/memory/global.ts', true],
    ['src/memory/store.ts', true],
    ['src/automation/store.ts', true],
    ['src/health/store.ts', false],
  ];
  for (const [path, needsSerialising] of wholeFileStores) {
    checks.push({
      name: `whole-file state writes are atomic: ${path}`,
      run: async () => {
        const source = await text(path);
        const atomic = /utils\/atomic\.js/.test(source) || /function (replaceFile|writeAtomic|writeFileAtomic)/.test(source);
        const serialised = !needsSerialising || /serializeWrites|private async lock|private async withLock/.test(source);
        return atomic && serialised;
      },
    });
  }
  checks.push({ name: 'the checkpoint history is capped', run: async () => /MAX_CHECKPOINT_ENTRIES\s*=\s*\d+/.test(await text('src/session/checkpoint.ts')) });

  checks.push({ name: 'tool scope source exists', run: () => exists('src/tools/scope.ts') });
  const toolNeedles: Array<[string, string]> = [
    ['src/tools/activity.ts', 'recentActivityTool'],
    ['src/tools/cacheProbe.ts', 'cacheProbeTool'],
    ['src/tools/scope.ts', 'resolveToolScope'],
    ['src/tools/scope.ts', 'selectScopedTools'],
    ['src/tools/activity.ts', 'git: not a git repository'],
    ['src/tools/nav.ts', 'findSymbolTool'],
    ['src/tools/nav.ts', 'findReferencesTool'],
    ['src/nav/store.ts', 'NavIndexStore'],
    ['src/nav/extract.ts', 'extractSymbolsFromSource'],
    ['src/nav/extract.ts', 'extractPython'],
    ['src/nav/ignore.ts', 'detectNavLanguage'],
    ['src/tools/files.ts', 'resolveWorkspacePath'],
    ['src/tools/files.ts', 'writeFileTool'],
    ['src/tools/files.ts', 'readFileTool'],
    ['src/tools/files.ts', 'listFilesTool'],
    ['src/tools/git.ts', 'gitStatusTool'],
    ['src/tools/git.ts', 'gitDiffTool'],
    ['src/tools/git.ts', 'gitLogTool'],
    ['src/tools/growth.ts', 'diskGrowthTool'],
    ['src/tools/growth.ts', 'recent large files'],
    ['src/tools/search.ts', 'searchTextTool'],
    ['src/tools/shell.ts', 'runCommandTool'],
    ['src/tools/docx.ts', 'createDocxTool'],
    ['src/tools/docx.ts', 'buildDocx'],
    ['src/tools/docx.ts', 'crc32'],
    ['src/tools/disk.ts', 'diskInfoTool'],
    ['src/tools/disk.ts', 'statfs'],
    ['src/tools/environment.ts', 'environmentInfoTool'],
    ['src/tools/environment.ts', 'workspaceRoot'],
    ['src/tools/rename.ts', 'renameFileTool'],
    ['src/tools/rename.ts', 'resolveDesktopPath'],
    ['src/tools/patch.ts', 'applyPatchTool'],
    ['src/tools/process.ts', 'processMemoryTool'],
    ['src/tools/process.ts', 'powershell.exe'],
    ['src/tools/projectIndex.ts', 'projectIndexTool'],
    ['src/tools/registry.ts', 'decideApproval'],
    ['src/tools/registry.ts', 'diffPreview'],
    ['src/tools/registry.ts', 'beforeTool'],
    ['src/tools/registry.ts', 'afterTool'],
    ['src/tools/registry.ts', 'onError'],
    ['src/tools/registry.ts', 'formatApprovalPrompt'],
    ['src/tools/registry.ts', 'formatApprovalOutcome'],
    ['src/tools/registry.ts', 'locale'],
    ['src/tools/index.ts', 'createDefaultToolRegistry'],
  ];
  toolNeedles.forEach(([path, needle]) => checks.push({ name: `tool source ${path} contains ${needle}`, run: () => contains(path, needle) }));

  const workspace = root;
  checks.push({ name: 'path policy allows workspace file', run: () => isInsideWorkspace(workspace, 'src/index.ts') });
  checks.push({ name: 'path policy blocks parent traversal', run: () => !isInsideWorkspace(workspace, '../outside.txt') });
  checks.push({ name: 'path policy blocks rm -rf', run: () => isBlockedCommand('rm -rf /') });
  checks.push({ name: 'path policy blocks git reset hard', run: () => isBlockedCommand('git reset --hard HEAD') });
  checks.push({ name: 'path policy blocks shutdown', run: () => isBlockedCommand('shutdown now') });
  checks.push({ name: 'auto policy allows node version', run: () => isAutoAllowedCommand('node --version') });
  checks.push({ name: 'auto policy allows npm test', run: () => isAutoAllowedCommand('npm test') });
  checks.push({ name: 'auto policy rejects arbitrary command', run: () => !isAutoAllowedCommand('curl https://example.com') });
  checks.push({ name: 'policy has deny mode handling', run: () => contains('src/safety/policy.ts', "mode === 'deny'") });
  checks.push({ name: 'policy has interactive approval prompt marker', run: () => contains('src/safety/policy.ts', 'needsPrompt') });
  checks.push({ name: 'policy exposes askForApproval', run: () => contains('src/safety/policy.ts', 'askForApproval') });
  checks.push({
    name: 'policy auto write allowlist is behavioural',
    run: () =>
      isAutoAllowedWrite(workspace, 'src/index.ts')
      && !isAutoAllowedWrite(workspace, '.git/config')
      && !isAutoAllowedWrite(workspace, 'node_modules/pkg/index.js'),
  });
  checks.push({
    name: 'policy blocks credential writes in auto mode',
    run: () =>
      !isAutoAllowedWrite(workspace, join(homedir(), '.ssh', 'authorized_keys'), 'unrestricted')
      && !isAutoAllowedWrite(workspace, join(homedir(), '.aws', 'credentials'), 'unrestricted'),
  });

  const configNeedles = ['loadConfig', 'safeConfig', 'requireProviderAuth', 'defaultProfile', 'profiles', 'redactSecret'];
  configNeedles.forEach((needle) => checks.push({ name: `config source contains ${needle}`, run: () => contains('src/config/config.ts', needle) }));

  const pluginNeedles = ['readPluginManifest', 'plugin_', 'loadPluginTools'];
  pluginNeedles.forEach((needle) => checks.push({ name: `plugin source contains ${needle}`, run: async () => (await contains('src/plugins/manifest.ts', needle)) || (await contains('src/plugins/loader.ts', needle)) }));

  const mcpNeedles = ['readMcpConfig', 'loadMcpManager', 'McpClient', 'mcp_', 'Content-Length', 'tools/call', 'AICODE_MCP'];
  mcpNeedles.forEach((needle) => checks.push({
    name: `mcp source contains ${needle}`,
    run: async () =>
      (await contains('src/mcp/config.ts', needle))
      || (await contains('src/mcp/manager.ts', needle))
      || (await contains('src/mcp/client.ts', needle))
      || (await contains('src/mcp/bridge.ts', needle))
      || (await contains('src/mcp/framing.ts', needle))
      || (await contains('src/index.ts', needle))
      || (await contains('src/runtime/createRuntime.ts', needle)),
  }));

  const sandboxNeedles = ['runSandboxedCommand', 'buildSandboxEnv', 'killProcessTree', 'AICODE_SANDBOX', 'taskkill', 'isSecretEnvKey'];
  sandboxNeedles.forEach((needle) => checks.push({
    name: `sandbox source contains ${needle}`,
    run: async () =>
      (await contains('src/safety/sandbox.ts', needle))
      || (await contains('src/tools/shell.ts', needle))
      || (await contains('src/plugins/loader.ts', needle)),
  }));

  const inputNeedles = ['MAX_USER_TEXT_BYTES_HARD', 'readUserTurn', 'foldTextByLines', 'prepareUserContent', 'captureClipboardImage', 'noWrap', 'image_url'];
  inputNeedles.forEach((needle) => checks.push({
    name: `input/attachments source contains ${needle}`,
    run: async () =>
      (await contains('src/cli/limits.ts', needle))
      || (await contains('src/cli/input.ts', needle))
      || (await contains('src/cli/attachments.ts', needle))
      || (await contains('src/providers/protocol.ts', needle))
      || (await contains('src/ui/terminal.ts', needle))
      || (await contains('src/cli/commands.ts', needle)),
  }));

  const readPathNeedles = ['resolveReadablePath', 'extractDocxText', 'desktop/'];
  readPathNeedles.forEach((needle) => checks.push({
    name: `readable path source contains ${needle}`,
    run: async () =>
      (await contains('src/safety/policy.ts', needle))
      || (await contains('src/tools/files.ts', needle)),
  }));

  const hookNeedles = ['createNoopHooks', 'beforeTool', 'afterTool', 'onError'];
  hookNeedles.forEach((needle) => checks.push({ name: `hook source contains ${needle}`, run: () => contains('src/hooks/hooks.ts', needle) }));

  const sessionNeedles = ['SessionStore', 'appendMessage', 'appendToolCall', 'appendFinalAnswer', 'sessions', 'toolCalls', 'finalAnswers'];
  sessionNeedles.forEach((needle) => checks.push({ name: `session source contains ${needle}`, run: () => contains('src/session/store.ts', needle) }));

  const checkpointNeedles = ['CheckpointStore', 'beforeWrite', 'beforeRename', 'undoLast'];
  checkpointNeedles.forEach((needle) => checks.push({ name: `checkpoint source contains ${needle}`, run: () => contains('src/session/checkpoint.ts', needle) }));

  const cliNeedles: Array<[string, string]> = [
    ['src/cli/args.ts', '--provider'],
    ['src/cli/args.ts', '--approval'],
    ['src/cli/args.ts', '--session-dir'],
    ['src/cli/args.ts', '--config'],
    ['src/cli/args.ts', '--profile'],
    ['src/cli/args.ts', '--resume'],
    ['src/cli/args.ts', '--prompt'],
    ['src/cli/args.ts', '--version'],
    ['src/cli/args.ts', '--json'],
    ['src/cli/args.ts', '--no-color'],
    ['src/cli/args.ts', '--quiet'],
    ['src/cli/args.ts', '--verbose'],
    ['src/cli/args.ts', '--debug'],
    ['src/ui/resultCard.ts', 'formatResultCard'],
    ['src/cli/args.ts', '--ci'],
    ['src/cli/args.ts', '--no-input'],
    ['src/cli/args.ts', '--doctor'],
    ['src/cli/args.ts', 'completion'],
    ['src/cli/completion.ts', 'completionScript'],
    ['src/cli/completion.ts', 'powershell'],
    ['src/cli/doctor.ts', 'runDoctor'],
    ['src/cli/doctor.ts', 'formatDoctor'],
    ['src/cli/commands.ts', '/help'],
    ['src/cli/commands.ts', '/actions'],
    ['src/cli/commandPalette.ts', 'runCommandPalette'],
    ['src/cli/commandPalette.ts', 'commandPaletteItems'],
    ['src/cli/askCard.ts', 'readAskCardTurn'],
    ['src/cli/askCard.ts', 'renderAskCardFrame'],
    ['src/ui/overlay.ts', 'showOverlayMenu'],
    ['src/cli/messageActions.ts', 'runMessageActions'],
    ['src/cli/commands.ts', '/status'],
    ['src/cli/commands.ts', '/provider'],
    ['src/cli/commands.ts', '/model'],
    ['src/cli/commands.ts', '/config'],
    ['src/cli/commands.ts', '/tools'],
    ['src/cli/commands.ts', '/summary'],
    ['src/cli/commands.ts', '/plan'],
    ['src/cli/commands.ts', '/export'],
    ['src/cli/commands.ts', '/sessions'],
    ['src/cli/commands.ts', '/undo'],
    ['src/ui/home.ts', 'renderHomeScreen'],
    ['src/cli/commands.ts', '/不准偷懒开发'],
    ['src/cli/commands.ts', '/exit'],
    ['src/cli/repl.ts', 'handleLazyDevInput'],
    ['src/cli/repl.ts', 'runPromptMode'],
    ['src/cli/repl.ts', 'runRepl'],
    ['src/cli/repl.ts', 'interactiveRuntime'],
    ['src/cli/repl.ts', 'confirm: async'],
    ['src/ui/terminal.ts', 'turnStart'],
    ['src/ui/terminal.ts', 'jsonEvent'],
    ['src/ui/terminal.ts', 'noColor'],
    ['src/ui/terminal.ts', 'final'],
    ['src/ui/terminal.ts', 'toolStart'],
    ['src/ui/terminal.ts', 'toolResult'],
    ['src/ui/terminal.ts', 'statusIndicatorLine'],
    ['src/ui/terminal.ts', 'writeKeyValue'],
    ['src/ui/terminal.ts', 'wrapLines'],
    ['src/ui/terminal.ts', 'displayWidth'],
    ['src/ui/terminal.ts', 'colors'],
    ['src/ui/terminal.ts', 'writeSessionHeader'],
    ['src/ui/home.ts', 'renderHomeScreen'],
    ['src/ui/consoleWrap.ts', 'disableConsoleSoftWrap'],
    ['src/index.ts', 'createAgentRuntime'],
    ['src/index.ts', 'desktopBridge'],
    ['src/runtime/createRuntime.ts', 'createDefaultToolRegistry'],
    ['src/cli/desktopBridge.ts', 'bridge_ready'],
    ['src/cli/desktopBridge.ts', 'approval_needed'],
    ['src/cli/desktopBridge.ts', 'DesktopApprovalBroker'],
  ];
  cliNeedles.forEach(([path, needle]) => checks.push({ name: `cli ${path} contains ${needle}`, run: () => contains(path, needle) }));

  const agentNeedles = ['runAgentTurn', 'maxSteps', 'appendToolCall', 'appendFinalAnswer', 'provider.complete', 'projectContext', 'Model request failed', 'planLocalFallback', 'isTerminalToolFailure', 'prepareToolAction(runtime, action).call.execute'];
  agentNeedles.forEach((needle) => checks.push({ name: `agent contains ${needle}`, run: () => contains('src/agent/agent.ts', needle) }));

  const contextNeedles = ['readProjectContext', 'formatProjectContext', 'cacheKey', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md'];
  contextNeedles.forEach((needle) => checks.push({ name: `context contains ${needle}`, run: () => contains('src/agent/context.ts', needle) }));
  const contextBudgetNeedles = [
    'compactMessagesForModel',
    'resolveContextBudgetChars',
    'resolveContextBudgetConfig',
    'AICODE_CONTEXT_BUDGET_CHARS',
    'AICODE_CONTEXT_SOFT_RATIO',
    'stripHistoricalImages',
    'keepPrefix',
    'getProjectContextCacheStats',
  ];
  contextBudgetNeedles.forEach((needle) => checks.push({
    name: `context budget contains ${needle}`,
    run: async () =>
      (await contains('src/agent/contextBudget.ts', needle))
      || (await contains('src/agent/context.ts', needle)),
  }));
  checks.push({ name: 'agent uses compactMessagesForModel', run: () => contains('src/agent/agent.ts', 'compactMessagesForModel') });

  const cacheProbeNeedles = ['collectCacheProbe', 'formatCacheProbe', 'averageHitRate', 'getNavCacheStats', '/cache'];
  cacheProbeNeedles.forEach((needle) => checks.push({
    name: `cache probe contains ${needle}`,
    run: async () =>
      (await contains('src/probe/cacheProbe.ts', needle))
      || (await contains('src/nav/store.ts', needle))
      || (await contains('src/cli/commands.ts', needle))
      || (await contains('src/cli/doctor.ts', needle)),
  }));

  const i18nNeedles = ['detectLocale', 'formatApprovalPrompt', '是否批准', 'locale'];
  i18nNeedles.forEach((needle) => checks.push({
    name: `i18n contains ${needle}`,
    run: async () =>
      (await contains('src/i18n/locale.ts', needle))
      || (await contains('src/i18n/messages.ts', needle))
      || (await contains('src/tools/registry.ts', needle))
      || (await contains('src/agent/agent.ts', needle)),
  }));

  const markdownNeedles = ['stripMarkdownDecorations', 'MarkdownStreamCleaner', 'Do not use Markdown decorations'];
  markdownNeedles.forEach((needle) => checks.push({
    name: `markdown plain-output contains ${needle}`,
    run: async () =>
      (await contains('src/ui/markdown.ts', needle))
      || (await contains('src/ui/terminal.ts', needle))
      || (await contains('src/providers/protocol.ts', needle)),
  }));

  const fallbackNeedles = ['planLocalFallback', 'rename_file', 'previousUserPrompt'];
  fallbackNeedles.forEach((needle) => checks.push({ name: `fallback contains ${needle}`, run: () => contains('src/agent/fallback.ts', needle) }));

  const toolStrategyNeedles = ['planToolStrategy', 'formatToolStrategy', 'recoveryHintForToolFailure', 'code_edit', 'disk_growth'];
  toolStrategyNeedles.forEach((needle) => checks.push({ name: `tool strategy contains ${needle}`, run: () => contains('src/agent/toolStrategy.ts', needle) }));

  const commandExtractNeedles: Array<[string, string]> = [
    ['src/agent/commandExtract/extract.ts', 'extractCommand'],
    ['src/agent/commandExtract/plan.ts', 'planCommand'],
    ['src/agent/commandExtract/execute.ts', 'executeCommandPlan'],
    ['src/agent/agent.ts', 'executeCommandPlan'],
    ['src/providers/mock.ts', 'extractCommand'],
  ];
  commandExtractNeedles.forEach(([path, needle]) => checks.push({ name: `command extract ${path} contains ${needle}`, run: () => contains(path, needle) }));
  const commandExtractTestNeedles = [
    'extracts high-confidence readonly intents and slots',
    'plans direct execution only for high-confidence readonly tools',
    'high-confidence readonly prompt executes tools without calling provider',
    'strategy-only edit prompt still calls provider with strategy text',
  ];
  commandExtractTestNeedles.forEach((needle) => checks.push({ name: `command extract test contains ${needle}`, run: () => contains('tests/command-extract.test.ts', needle) }));

  const cliProcessTestNeedles = ['CLI prints package version', 'CLI emits JSON events', 'CLI --no-input exits nonzero', 'CLI doctor reports local readiness', 'CLI prints bash completion script'];
  cliProcessTestNeedles.forEach((needle) => checks.push({ name: `cli process test contains ${needle}`, run: () => contains('tests/cli-process.test.ts', needle) }));

  const smokeNeedles = ['multi-tool smoke chain', 'natural-language tool chains', 'provider protocol parses', 'project_status', 'write_file', 'read_file', 'search_text', 'run_command', 'AICODE_SMOKE_MULTI_TOOL', 'AICODE_NL_MARKER', 'toolCalls'];
  smokeNeedles.forEach((needle) => checks.push({ name: `smoke test contains ${needle}`, run: () => contains('tests/smoke.test.ts', needle) }));

  const terminalUiTestNeedles = ['TerminalUI lays out task assistant and tool output', 'omits empty tool output blocks', 'does not column-reflow long assistant lines', 'folds tool process into bullet rows by default'];
  terminalUiTestNeedles.forEach((needle) => checks.push({ name: `terminal ui test contains ${needle}`, run: () => contains('tests/terminal-ui.test.ts', needle) }));

  const approvalNeedles = ['ask approval blocks write tools', 'after confirmation', 'cancelled by user'];
  approvalNeedles.forEach((needle) => checks.push({ name: `approval test contains ${needle}`, run: () => contains('tests/approval.test.ts', needle) }));

  const autonomyTestNeedles = ['project context cache keeps stable cache key', 'agent continues after recoverable tool failure'];
  autonomyTestNeedles.forEach((needle) => checks.push({ name: `autonomy test contains ${needle}`, run: () => contains('tests/autonomy.test.ts', needle) }));

  const toolStrategyTestNeedles = [
    'tool strategy classifies disk growth',
    'tool strategy classifies code edit',
    'tool system prompt keeps strategy in the dynamic tail after the stable prefix',
    'recovery hints explain path and edit failures',
  ];
  toolStrategyTestNeedles.forEach((needle) => checks.push({ name: `tool strategy test contains ${needle}`, run: () => contains('tests/tool-strategy.test.ts', needle) }));

  const configTestNeedles = ['loadConfig applies config profiles', 'safeConfig redacts API keys', 'requireProviderAuth rejects missing hosted provider key', '/config slash command'];
  configTestNeedles.forEach((needle) => checks.push({ name: `config test contains ${needle}`, run: () => contains('tests/config.test.ts', needle) }));

  const activityTestNeedles = ['recent_activity summarizes sessions and files without git', 'mock provider uses recent_activity', 'tool system prompt tells models to use recent_activity'];
  activityTestNeedles.forEach((needle) => checks.push({ name: `activity test contains ${needle}`, run: () => contains('tests/activity.test.ts', needle) }));

  const contextTestNeedles = ['git tools are registered', 'project context reads instruction files', 'slash commands summarize plan'];
  contextTestNeedles.forEach((needle) => checks.push({ name: `context test contains ${needle}`, run: () => contains('tests/context.test.ts', needle) }));

  const pluginTestNeedles = ['plugin manifest loads', 'plugin tools execute through the registry', 'hook lifecycle receives'];
  pluginTestNeedles.forEach((needle) => checks.push({ name: `plugin test contains ${needle}`, run: () => contains('tests/plugins.test.ts', needle) }));

  const mcpTestNeedles = [
    'MCP Content-Length framing round-trips',
    'MCP config normalizes',
    'MCP manager connects stdio echo server',
    'AICODE_MCP=0',
    'isolates a failing server',
  ];
  mcpTestNeedles.forEach((needle) => checks.push({ name: `mcp test contains ${needle}`, run: () => contains('tests/mcp.test.ts', needle) }));

  const sandboxTestNeedles = [
    'sandbox env scrub removes secrets',
    'validateSandboxCommand rejects null bytes',
    'runSandboxedCommand executes in workspace',
    'times out and kills hanging process',
    'run_command tool uses sandbox',
  ];
  sandboxTestNeedles.forEach((needle) => checks.push({ name: `sandbox test contains ${needle}`, run: () => contains('tests/sandbox.test.ts', needle) }));

  const processTestNeedles = ['process_memory tool reports', 'mock provider uses process_memory', 'tool system prompt tells models'];
  processTestNeedles.forEach((needle) => checks.push({ name: `process test contains ${needle}`, run: () => contains('tests/process.test.ts', needle) }));

  const environmentTestNeedles = ['environment_info tool reports runtime facts', 'mock provider uses environment_info', 'tool system prompt tells models to use environment_info'];
  environmentTestNeedles.forEach((needle) => checks.push({ name: `environment test contains ${needle}`, run: () => contains('tests/environment.test.ts', needle) }));

  const diskTestNeedles = ['disk_info reports disk capacity', 'mock provider uses disk_info', 'tool system prompt tells models to use disk_info'];
  diskTestNeedles.forEach((needle) => checks.push({ name: `disk test contains ${needle}`, run: () => contains('tests/disk.test.ts', needle) }));

  const growthTestNeedles = ['disk_growth reports recent large files', 'mock provider uses disk_growth', 'tool system prompt tells models to use disk_growth'];
  growthTestNeedles.forEach((needle) => checks.push({ name: `growth test contains ${needle}`, run: () => contains('tests/growth.test.ts', needle) }));

  const sessionTestNeedles = ['parseArgs supports --resume', 'SessionStore loads a saved session for resume', 'second turn'];
  sessionTestNeedles.forEach((needle) => checks.push({ name: `session test contains ${needle}`, run: () => contains('tests/session.test.ts', needle) }));

  const docxTestNeedles = ['create_docx creates a real Word document at the approved absolute path', 'PK'];
  docxTestNeedles.forEach((needle) => checks.push({ name: `docx test contains ${needle}`, run: () => contains('tests/docx.test.ts', needle) }));

  const renameTestNeedles = ['rename_file renames an approved absolute file without touching the user Desktop', 'local fallback plans rename'];
  renameTestNeedles.forEach((needle) => checks.push({ name: `rename test contains ${needle}`, run: () => contains('tests/rename.test.ts', needle) }));

  const checkpointTestNeedles = ['checkpoints undo the last write_file change', 'project_index reports key files'];
  checkpointTestNeedles.forEach((needle) => checks.push({ name: `checkpoint test contains ${needle}`, run: () => contains('tests/checkpoint.test.ts', needle) }));

  const taskBoardFileNeedles: Array<[string, string]> = [
    ['src/tasks/store.ts', 'TaskBoardStore'],
    ['src/tasks/planner.ts', 'planBoardFromGoal'],
    ['src/tasks/planner.ts', 'shouldUseTaskBoard'],
    ['src/tasks/runtime.ts', 'runTaskBoardLoop'],
    ['src/tasks/completion.ts', 'detectTaskCompletion'],
    ['src/cli/commands.ts', '/plan confirm'],
    ['src/cli/repl.ts', 'continueTaskBoard'],
  ];
  taskBoardFileNeedles.forEach(([path, needle]) => checks.push({ name: `task board ${path} contains ${needle}`, run: () => contains(path, needle) }));

  const taskBoardTestNeedles = [
    'TaskBoardStore saves loads and lists boards',
    'shouldUseTaskBoard accepts large multi-step goals',
    'runtime selects dependency-aware next task',
    'large goal drafts a board and confirmPlan auto-runs tasks',
  ];
  taskBoardTestNeedles.forEach((needle) => checks.push({ name: `task board test contains ${needle}`, run: () => contains('tests/task-board.test.ts', needle) }));

  const verifyNeedles: Array<[string, string]> = [
    ['src/tasks/verify.ts', 'runVerifySuite'],
    ['src/tasks/verify.ts', 'discoverVerifyCommands'],
    ['src/tasks/verify.ts', 'buildRepairPrompt'],
    ['src/tasks/runtime.ts', 'completeWithVerification'],
  ];
  verifyNeedles.forEach(([path, needle]) => checks.push({ name: `verify loop ${path} contains ${needle}`, run: () => contains(path, needle) }));
  const verifyTestNeedles = [
    'discoverVerifyCommands finds typecheck test build scripts',
    'runVerifySuite fails on first nonzero command and truncates output',
    'task board requires verification before done and repairs once',
  ];
  verifyTestNeedles.forEach((needle) => checks.push({ name: `verify test contains ${needle}`, run: () => contains('tests/task-verify.test.ts', needle) }));

  const projectMemoryFileNeedles: Array<[string, string]> = [
    ['src/memory/store.ts', 'ProjectMemoryStore'],
    ['src/memory/extract.ts', 'extractMemoryCandidates'],
    ['src/memory/select.ts', 'selectRelevantMemories'],
    ['src/memory/record.ts', 'maybeRecordTaskMemory'],
    ['src/tasks/runtime.ts', 'maybeRecordTaskMemory'],
    ['src/cli/commands.ts', '/memory add'],
    ['src/cli/repl.ts', 'formatMemories'],
  ];
  projectMemoryFileNeedles.forEach(([path, needle]) => checks.push({ name: `project memory ${path} contains ${needle}`, run: () => contains(path, needle) }));

  const projectMemoryTestNeedles = [
    'ProjectMemoryStore adds lists and soft-forgets entries',
    'extractMemoryCandidates records decisions and pitfalls',
    'runTaskBoardLoop records memory and injects it into later task prompts',
    '/memory supports add list and forget',
  ];
  projectMemoryTestNeedles.forEach((needle) => checks.push({ name: `project memory test contains ${needle}`, run: () => contains('tests/project-memory.test.ts', needle) }));

  const gitSafetyFileNeedles: Array<[string, string]> = [
    ['src/git-safety/service.ts', 'GitSafetyService'],
    ['src/git-safety/rollback.ts', 'GitRollbackService'],
    ['src/git-safety/publisher.ts', 'GitRemotePublisher'],
    ['src/git-safety/snapshot.ts', 'refs/aicode/checkpoints/'],
    ['src/git-safety/snapshot.ts', 'GIT_INDEX_FILE'],
    ['src/cli/commands.ts', '/git publish'],
    ['src/cli/commands.ts', '/rollback show|preview|apply'],
    ['src/agent/agent.ts', 'gitSafetyUnit'],
    ['src/tasks/runtime.ts', 'gitSafety'],
  ];
  gitSafetyFileNeedles.forEach(([path, needle]) => checks.push({ name: `git safety ${path} contains ${needle}`, run: () => contains(path, needle) }));

  const gitSafetyTestNeedles = [
    'GitSnapshotStore creates readable baseline and result refs',
    'snapshot creation preserves HEAD branch worktree and real index',
    'GitSafetyService creates one baseline and one result per unit',
    'selective rollback restores only paths changed by the selected unit',
    'post-result worktree edit conflicts and causes zero rollback writes',
    'publisher asks independently for every push',
  ];
  gitSafetyTestNeedles.forEach((needle) => {
    checks.push({
      name: `git safety test contains ${needle}`,
      run: async () => {
        for (const path of ['tests/git-safety.test.ts', 'tests/git-rollback.test.ts', 'tests/git-publisher.test.ts']) {
          if (await contains(path, needle)) return true;
        }
        return false;
      },
    });
  });

  checks.push({
    name: 'shell auto allowlist no longer includes generic git branch mutation pattern',
    run: async () => !(await contains('src/safety/policy.ts', '(status|diff|log|branch)')),
  });
  checks.push({
    name: 'git safety modules avoid reset --hard and checkout -f',
    run: async () => {
      for (const path of ['src/git-safety/snapshot.ts', 'src/git-safety/rollback.ts', 'src/git-safety/service.ts', 'src/git-safety/publisher.ts']) {
        const body = await text(path);
        if (body.includes('reset --hard') || body.includes('checkout -f') || body.includes('run_command')) return false;
      }
      return true;
    },
  });

  const readmeNeedles = ['aicode CLI MVP', 'OpenAI-compatible', 'Anthropic provider', 'Sessions', '--resume', 'Slash Commands', '不准偷懒开发', 'Verification', 'npm run smoke', 'npm run live-smoke', 'npm run audit:100', 'Task boards', 'Project memory', 'Git safety', '/rollback', '/git publish', 'Natural-language command extraction', 'Task verify loop', 'Codebase navigation', 'Context budget', 'Git workflow', 'Native tool calling', 'stream', 'Live provider smoke', 'MCP', '.aicode/mcp.json', '/mcp', 'Process sandbox', 'AICODE_SANDBOX', '/attach', '/paste-image', '25KB', '/cache'];
  readmeNeedles.forEach((needle) => checks.push({ name: `README contains ${needle}`, run: () => contains('README.md', needle) }));

  checks.push({ name: 'terminal UI has section role colors', run: () => contains('src/ui/terminal.ts', 'section Task') || contains('src/ui/terminal.ts', 'statusIndicatorLine') });

  const matrixNeedles = ['Capability Matrix', 'Command UX/help/version', 'Plugins/hooks', 'MCP', 'stdio', 'OS sandbox', 'process sandbox', 'Final Verification Checklist', 'Long-task planning / task board', 'Project memory', 'Git safety / rollback log', 'Natural-language command extraction', 'Task verify loop', 'Codebase navigation', 'Python/Go/Rust/Java/Kotlin', 'Context budget / compaction', 'Cache probe', 'aicode/board-', 'native tools/tool_calls', 'SSE text streaming', 'live provider smoke'];
  matrixNeedles.forEach((needle) => checks.push({ name: `capability matrix contains ${needle}`, run: () => contains('docs/capability-matrix.md', needle) }));

  const liveSmokeNeedles = ['resolveLiveSmokePlan', 'runLiveSmoke', 'AICODE_LIVE_SMOKE', 'OPENAI_API_KEY'];
  liveSmokeNeedles.forEach((needle) => checks.push({ name: `live smoke contains ${needle}`, run: () => contains('src/cli/liveSmoke.ts', needle) }));

  const gitWorkflowNeedles = ['ensureBoardBranch', 'commitBoardChanges', 'previewBoardCommit', 'boardBranchName'];
  gitWorkflowNeedles.forEach((needle) => checks.push({ name: `git workflow contains ${needle}`, run: () => contains('src/git-safety/workflow.ts', needle) }));

  const gitQuietNeedles = ['stripGitNoise', 'GIT_QUIET_CONFIG_ARGS', 'advice.addIgnoredFile=false', 'summarizeGitSafetyWarning'];
  gitQuietNeedles.forEach((needle) => checks.push({
    name: `git quiet source contains ${needle}`,
    run: async () =>
      (await contains('src/git-safety/git.ts', needle))
      || (await contains('src/agent/agent.ts', needle)),
  }));

  checks.push({ name: 'mock provider returns provider name', run: () => createMockProvider().name === 'mock' });
  checks.push({ name: 'mock provider returns configured model', run: () => createMockProvider('x').model === 'x' });
  checks.push({
    name: 'mock provider emits action for smoke prompt',
    run: async () => {
      const response = await createMockProvider().complete({
        messages: [{ role: 'user', content: 'smoke multi-tool task', createdAt: new Date().toISOString() }],
        tools: registry.specs(),
        workspaceRoot: root,
      });
      return response.actions.length === 1 && response.actions[0]?.type === 'tool';
    },
  });

  checks.push({
    name: 'mock provider emits action for natural-language prompt',
    run: async () => {
      const response = await createMockProvider().complete({
        messages: [{ role: 'user', content: '请帮我写 .smoke/nl.md，读取它，搜索 AICODE_NL_MARKER，然后运行 node --version', createdAt: new Date().toISOString() }],
        tools: registry.specs(),
        workspaceRoot: root,
      });
      return response.actions.length === 1 && response.actions[0]?.type === 'tool';
    },
  });

  checks.push({ name: 'audit has at least 100 checks', run: () => checks.length >= 100 });
  return checks;
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('checks.js')) {
  const result = await runAuditChecks(process.cwd());
  if (result.failures.length > 0 || result.total < 100) {
    process.exitCode = 1;
  }
}
