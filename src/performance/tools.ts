/**
 * tools.ts — 性能工具集成（CLI 工具注册）
 * 
 * 将性能分析、基准测试等功能注册为 CLI 工具
 */

import { defineTool } from '../tools/define.js';
import type { ToolResult } from '../tools/types.js';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { globSync } from 'glob';
import * as ts from 'typescript';
import {
  analyzePerformance,
  type PerformanceIssueSeverity,
} from './performance-analyzer.js';
import {
  benchmark,
  compareBenchmarks,
  detectRegression,
  generateComparisonReport,
  stressTest,
  type BenchmarkResult,
} from './benchmark.js';

const execFileAsync = promisify(execFile);

function assertWorkspaceFile(file: string, workspaceRoot: string): string {
  if (isAbsolute(file)) throw new Error('file must be relative to the workspace');
  const absolute = resolve(workspaceRoot, file);
  const rel = relative(resolve(workspaceRoot), absolute);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error('file must stay inside the workspace');
  }
  return absolute;
}

type ChildBenchmark = {
  name: string;
  iterations: number;
  totalTime: number;
  mean: number;
  median: number;
  min: number;
  max: number;
  p95: number;
  iterationsPerSecond: number;
};

async function benchmarkImportedFunction(
  file: string,
  functionName: string,
  args: unknown[],
  iterations: number,
  workspaceRoot: string,
): Promise<ChildBenchmark> {
  const sourcePath = assertWorkspaceFile(file, workspaceRoot);
  const extension = extname(sourcePath).toLowerCase();
  if (!['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts'].includes(extension)) {
    throw new Error('benchmark_file_function only supports JavaScript or TypeScript source files');
  }
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(functionName)) {
    throw new Error('functionName must be a valid exported identifier');
  }

  let modulePath = sourcePath;
  let temporaryRoot: string | undefined;
  try {
    if (['.ts', '.tsx', '.mts', '.cts'].includes(extension)) {
      temporaryRoot = await mkdtemp(resolve(tmpdir(), 'aicode-benchmark-'));
      const source = await readFile(sourcePath, 'utf8');
      const transpiled = ts.transpileModule(source, {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.NodeNext,
          esModuleInterop: true,
        },
        fileName: sourcePath,
      }).outputText;
      modulePath = resolve(temporaryRoot, 'module.mjs');
      await writeFile(modulePath, transpiled, 'utf8');
    }

    const runner = `
      import { performance } from 'node:perf_hooks';
      const file = process.env.AICODE_BENCH_FILE;
      const functionName = process.env.AICODE_BENCH_FUNCTION;
      const args = JSON.parse(process.env.AICODE_BENCH_ARGS || '[]');
      const iterations = Number(process.env.AICODE_BENCH_ITERATIONS || '1');
      console.log = (...values) => process.stderr.write(values.map(String).join(' ') + '\\n');
      console.warn = (...values) => process.stderr.write(values.map(String).join(' ') + '\\n');
      const loaded = await import(file);
      const candidate = loaded[functionName] ?? (loaded.default && loaded.default[functionName]);
      if (typeof candidate !== 'function') throw new Error('exported function not found: ' + functionName);
      for (let i = 0; i < 3; i += 1) await candidate(...args);
      const samples = [];
      const started = performance.now();
      for (let i = 0; i < iterations; i += 1) {
        const runStarted = performance.now();
        const value = candidate(...args);
        if (value && typeof value.then === 'function') await value;
        samples.push(performance.now() - runStarted);
      }
      const totalTime = performance.now() - started;
      samples.sort((a, b) => a - b);
      const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length;
      const percentile = (ratio) => samples[Math.min(samples.length - 1, Math.max(0, Math.ceil(ratio * samples.length) - 1))] || 0;
      process.stdout.write(JSON.stringify({
        name: functionName,
        iterations,
        totalTime,
        mean,
        median: samples[Math.floor(samples.length / 2)] || 0,
        min: samples[0] || 0,
        max: samples[samples.length - 1] || 0,
        p95: percentile(0.95),
        iterationsPerSecond: totalTime > 0 ? iterations / (totalTime / 1000) : 0,
      }));
    `;
    const result = await execFileAsync(process.execPath, ['--input-type=module', '--eval', runner], {
      cwd: workspaceRoot,
      windowsHide: true,
      timeout: 15_000,
      maxBuffer: 512 * 1024,
      env: {
        ...process.env,
        AICODE_BENCH_FILE: pathToFileURL(modulePath).href,
        AICODE_BENCH_FUNCTION: functionName,
        AICODE_BENCH_ARGS: JSON.stringify(args),
        AICODE_BENCH_ITERATIONS: String(iterations),
      },
    });
    const parsed = JSON.parse(result.stdout.trim()) as ChildBenchmark;
    if (!Number.isFinite(parsed.mean) || parsed.iterations !== iterations) throw new Error('benchmark runner returned invalid data');
    return parsed;
  } finally {
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  }
}

function syntheticBenchmark(name: string, mean: number): BenchmarkResult {
  const safeMean = Number.isFinite(mean) && mean >= 0 ? mean : 0;
  return {
    name,
    runs: [{ duration: safeMean }],
    statistics: { mean: safeMean, median: safeMean, min: safeMean, max: safeMean, stdDev: 0, variance: 0, p95: safeMean, p99: safeMean },
    iterationsPerSecond: safeMean > 0 ? 1000 / safeMean : 0,
    totalIterations: 1,
    totalTime: safeMean,
  };
}

function performanceMean(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const statistics = record.statistics;
  if (statistics && typeof statistics === 'object' && !Array.isArray(statistics)) {
    const mean = (statistics as Record<string, unknown>).mean;
    if (typeof mean === 'number' && Number.isFinite(mean) && mean >= 0) return mean;
  }
  for (const key of ['mean', 'meanMs', 'durationMs']) {
    const mean = record[key];
    if (typeof mean === 'number' && Number.isFinite(mean) && mean >= 0) return mean;
  }
  return undefined;
}

/**
 * 性能分析工具
 */
export const analyzePerformanceTool = defineTool({
  name: 'analyze_performance',
  description: '静态分析代码性能问题（算法复杂度、同步I/O、内存泄漏等）',
  risk: 'read',
  input: {
    file: {
      type: 'string',
      description: '要分析的文件路径',
      optional: true,
    },
    pattern: {
      type: 'string',
      description: 'Glob 模式匹配多个文件',
      optional: true,
    },
    severity: {
      type: 'string',
      description: '最低严重级别: info | minor | major | critical。默认 minor',
      optional: true,
    },
  },
  examples: [
    {
      input: { file: 'src/api/handler.ts' },
      output: '分析单个文件的性能问题',
    },
    {
      input: { pattern: 'src/**/*.ts', severity: 'major' },
      output: '分析所有文件，仅显示重大问题',
    },
  ],
  
  async execute({ file, pattern, severity = 'minor' }, context): Promise<ToolResult> {
    try {
      const files: string[] = [];
      
      if (file) {
        files.push(file);
      } else if (pattern) {
        files.push(...globSync(pattern, {
          cwd: context.cwd,
          ignore: ['**/node_modules/**', '**/dist/**'],
        }));
      } else {
        return {
          ok: false,
          output: '必须提供 file 或 pattern 参数',
        };
      }
      
      if (files.length === 0) {
        return {
          ok: true,
          output: '未找到匹配的文件',
        };
      }
      
      const severityLevels: PerformanceIssueSeverity[] = ['info', 'minor', 'major', 'critical'];
      const minIndex = severityLevels.indexOf(severity as PerformanceIssueSeverity);
      
      const allResults = [];
      
      for (const filePath of files) {
        const result = await analyzePerformance(filePath, context.cwd);
        
        // 过滤严重级别
        result.issues = result.issues.filter(issue => 
          severityLevels.indexOf(issue.severity) >= minIndex
        );
        
        if (result.issues.length > 0 || result.memoryLeakRisks.length > 0) {
          allResults.push({ file: filePath, result });
        }
      }
      
      if (allResults.length === 0) {
        return {
          ok: true,
          output: '✅ 未发现性能问题',
        };
      }
      
      const lines: string[] = [];
      lines.push('# 性能分析报告\n');
      
      let totalIssues = 0;
      let criticalCount = 0;
      let majorCount = 0;
      
      for (const { file: filePath, result } of allResults) {
        totalIssues += result.issues.length;
        criticalCount += result.issues.filter(i => i.severity === 'critical').length;
        majorCount += result.issues.filter(i => i.severity === 'major').length;
        
        lines.push(`## ${filePath}\n`);
        lines.push(`**性能评分:** ${result.estimatedScore}/100\n`);
        
        // 算法复杂度
        if (result.algorithmComplexities.size > 0) {
          lines.push('### 算法复杂度\n');
          for (const [funcName, complexity] of result.algorithmComplexities) {
            lines.push(`- **${funcName}**: ${complexity.timeComplexity} 时间，${complexity.spaceComplexity} 空间`);
            lines.push(`  - ${complexity.reasoning}`);
          }
          lines.push('');
        }
        
        // 性能问题
        if (result.issues.length > 0) {
          lines.push('### 性能问题\n');
          
          for (const issue of result.issues) {
            const icon = 
              issue.severity === 'critical' ? '🔴' :
              issue.severity === 'major' ? '🟠' :
              issue.severity === 'minor' ? '🟡' : 'ℹ️';
            
            lines.push(`${icon} **行 ${issue.line}** [${issue.severity}] ${issue.message}`);
            lines.push(`  - **问题:** ${issue.explanation}`);
            lines.push(`  - **建议:** ${issue.suggestion}`);
            
            if (issue.estimatedImpact) {
              lines.push(`  - **影响:** ${issue.estimatedImpact}`);
            }
            
            if (issue.example) {
              lines.push('  - **示例:**');
              lines.push('    ```typescript');
              lines.push(`    ${issue.example.split('\n').join('\n    ')}`);
              lines.push('    ```');
            }
            
            lines.push('');
          }
        }
        
        // 内存泄漏风险
        if (result.memoryLeakRisks.length > 0) {
          lines.push('### ⚠️ 内存泄漏风险\n');
          for (const risk of result.memoryLeakRisks) {
            lines.push(`- **行 ${risk.line}** [${risk.type}]: ${risk.description}`);
          }
          lines.push('');
        }
        
        // 优化建议
        if (result.optimizationSuggestions.length > 0) {
          lines.push('### 💡 优化建议\n');
          for (const suggestion of result.optimizationSuggestions) {
            lines.push(`- ${suggestion}`);
          }
          lines.push('');
        }
      }
      
      // 总结
      lines.push('## 总结\n');
      lines.push(`- 总问题数: ${totalIssues}`);
      lines.push(`- 严重问题: ${criticalCount}`);
      lines.push(`- 重大问题: ${majorCount}`);
      
      return {
        ok: true,
        output: lines.join('\n'),
        data: allResults,
      };
    } catch (error) {
      return {
        ok: false,
        output: `性能分析失败: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  },
});

/**
 * 基准测试工具（仅用于从文件导入的函数）
 */
export const benchmarkFileTool = defineTool({
  name: 'benchmark_file_function',
  description: '在隔离的 Node 子进程中对工作区文件导出的函数做真实基准测试（只允许工作区内的 JS/TS 文件）',
  risk: 'shell',
  input: {
    file: {
      type: 'string',
      description: '包含函数的文件路径',
    },
    functionName: {
      type: 'string',
      description: '要测试的导出函数名',
    },
    iterations: {
      type: 'number',
      description: '迭代次数，默认 100',
      optional: true,
    },
    args: {
      type: 'array',
      description: '传给函数的参数数组，默认 []',
      optional: true,
    },
  },
  examples: [
    {
      input: { file: 'src/utils.ts', functionName: 'calculate', iterations: 100 },
      output: '测试 utils.ts 中 calculate 函数的性能',
    },
  ],
  
  async execute({ file, functionName, iterations = 100, args = [] }, context): Promise<ToolResult> {
    try {
      const count = Math.max(1, Math.min(Math.floor(iterations), 100_000));
      const result = await benchmarkImportedFunction(file, functionName, args, count, context.cwd);
      return {
        ok: true,
        output: [
          `基准测试完成: ${file}#${functionName}`,
          `迭代次数: ${result.iterations}`,
          `平均耗时: ${result.mean.toFixed(4)} ms`,
          `中位数: ${result.median.toFixed(4)} ms; P95: ${result.p95.toFixed(4)} ms`,
          `吞吐量: ${result.iterationsPerSecond.toFixed(2)} ops/s`,
        ].join('\n'),
        data: result,
      };
    } catch (error) {
      return {
        ok: false,
        output: `基准测试失败: ${error instanceof Error ? error.message : String(error)}`,
        outcome: 'failed',
      };
    }
  },
});

/**
 * 性能回归检测工具（基于历史数据）
 */
export const detectRegressionFromHistoryTool = defineTool({
  name: 'detect_regression_from_history',
  description: '读取 .aicode/performance/history.jsonl（或指定 historyFile）中的基准记录，检测当前文件的性能回归',
  risk: 'read',
  input: {
    currentFile: {
      type: 'string',
      description: '当前版本文件路径',
    },
    threshold: {
      type: 'number',
      description: '回归阈值（百分比），默认 10%',
      optional: true,
    },
    historyFile: {
      type: 'string',
      description: '历史记录 JSONL 路径，默认 .aicode/performance/history.jsonl',
      optional: true,
    },
  },
  examples: [
    {
      input: { currentFile: 'src/processor.ts', threshold: 10 },
      output: '检测 processor.ts 性能是否回归',
    },
  ],
  
  async execute({ currentFile, threshold = 10, historyFile = '.aicode/performance/history.jsonl' }, context): Promise<ToolResult> {
    const historyPath = resolve(context.cwd, historyFile);
    let lines: string[];
    try {
      lines = (await readFile(historyPath, 'utf8')).split(/\r?\n/).filter(Boolean);
    } catch (error) {
      const code = error && typeof error === 'object' ? (error as NodeJS.ErrnoException).code : undefined;
      if (code === 'ENOENT') {
        return {
          ok: true,
          output: `没有找到性能历史记录: ${historyFile}`,
          data: { status: 'no_history', currentFile, historyFile, hasRegression: false },
        };
      }
      return { ok: false, output: `读取性能历史失败: ${error instanceof Error ? error.message : String(error)}`, outcome: 'failed' };
    }

    const normalized = currentFile.replaceAll('\\', '/');
    const records = lines.map((line) => {
      try { return JSON.parse(line) as Record<string, unknown>; } catch { return undefined; }
    }).filter((record): record is Record<string, unknown> => Boolean(record));
    const record = [...records].reverse().find((candidate) => {
      const file = candidate.currentFile ?? candidate.file;
      return typeof file === 'string' && file.replaceAll('\\', '/') === normalized;
    }) ?? records.at(-1);

    const baseline = record ? performanceMean(record.baseline ?? record.baselineMs ?? record.baselineMean) : undefined;
    const current = record ? performanceMean(record.current ?? record.currentMs ?? record.currentMean) : undefined;
    if (baseline === undefined || current === undefined) {
      return {
        ok: true,
        output: `未找到 ${currentFile} 的完整性能基准记录（需要 baseline 和 current）。`,
        data: { status: 'record_missing', currentFile, historyFile, hasRegression: false, records: records.length },
      };
    }

    const regression = detectRegression(
      syntheticBenchmark('baseline', baseline),
      syntheticBenchmark('current', current),
      Math.max(0, threshold),
    );
    return {
      ok: true,
      output: [
        `性能回归检测: ${currentFile}`,
        `baseline=${baseline.toFixed(4)} ms; current=${current.toFixed(4)} ms`,
        `变化=${regression.actualChange.toFixed(2)}%; 阈值=${regression.threshold}%`,
        regression.message,
      ].join('\n'),
      data: { status: 'compared', currentFile, historyFile, baseline, current, ...regression },
    };
  },
});

/**
 * 性能建议工具
 */
export const performanceSuggestionsTool = defineTool({
  name: 'performance_suggestions',
  description: '为项目生成性能优化建议',
  risk: 'read',
  input: {
    pattern: {
      type: 'string',
      description: 'Glob 模式，默认 "src/**/*.{ts,tsx,js,jsx}"',
      optional: true,
    },
  },
  examples: [
    {
      input: { pattern: 'src/**/*.ts' },
      output: '分析项目并生成优化建议',
    },
  ],
  
  async execute({ pattern = 'src/**/*.{ts,tsx,js,jsx}' }, context): Promise<ToolResult> {
    try {
      const files = globSync(pattern, {
        cwd: context.cwd,
        ignore: ['**/node_modules/**', '**/dist/**', '**/*.test.*'],
      });
      
      if (files.length === 0) {
        return {
          ok: true,
          output: '未找到匹配的文件',
        };
      }
      
      const allResults = [];
      const issuesByCategory = new Map<string, number>();
      let totalScore = 0;
      
      for (const file of files.slice(0, 20)) { // 限制最多20个文件
        const result = await analyzePerformance(file, context.cwd);
        allResults.push({ file, result });
        totalScore += result.estimatedScore;
        
        for (const issue of result.issues) {
          issuesByCategory.set(
            issue.category,
            (issuesByCategory.get(issue.category) || 0) + 1
          );
        }
      }
      
      const avgScore = totalScore / allResults.length;
      
      const lines: string[] = [];
      lines.push('# 项目性能优化建议\n');
      lines.push(`**平均性能评分:** ${avgScore.toFixed(1)}/100\n`);
      
      // 主要问题类别
      if (issuesByCategory.size > 0) {
        lines.push('## 主要问题分布\n');
        const sorted = Array.from(issuesByCategory.entries())
          .sort((a, b) => b[1] - a[1]);
        
        for (const [category, count] of sorted) {
          lines.push(`- **${category}**: ${count} 个问题`);
        }
        lines.push('');
      }
      
      // 通用建议
      lines.push('## 优化建议\n');
      
      if (issuesByCategory.get('algorithm')) {
        lines.push('### 算法优化');
        lines.push('- 使用 Map/Set 替代数组查找，降低时间复杂度');
        lines.push('- 减少嵌套循环，考虑预处理或缓存');
        lines.push('- 对大数据量使用分页或虚拟滚动\n');
      }
      
      if (issuesByCategory.get('io')) {
        lines.push('### I/O 优化');
        lines.push('- 将同步 I/O 替换为异步 API');
        lines.push('- 使用 Promise.all 并发处理多个 I/O');
        lines.push('- 考虑缓存频繁读取的数据\n');
      }
      
      if (issuesByCategory.get('memory')) {
        lines.push('### 内存优化');
        lines.push('- 及时清理定时器和事件监听器');
        lines.push('- 避免在全局作用域积累大对象');
        lines.push('- 使用 WeakMap/WeakSet 避免内存泄漏\n');
      }
      
      if (issuesByCategory.get('computation')) {
        lines.push('### 计算优化');
        lines.push('- 将不变的计算移到循环外');
        lines.push('- 使用 Web Worker 处理密集计算');
        lines.push('- 考虑使用 memoization 缓存结果\n');
      }
      
      // 最需要优化的文件
      const worst = allResults
        .sort((a, b) => a.result.estimatedScore - b.result.estimatedScore)
        .slice(0, 5);
      
      if (worst.length > 0) {
        lines.push('## 优先优化的文件\n');
        for (const { file, result } of worst) {
          lines.push(`- **${file}** (评分: ${result.estimatedScore}/100)`);
          lines.push(`  问题: ${result.issues.length} 个`);
        }
      }
      
      return {
        ok: true,
        output: lines.join('\n'),
        data: { avgScore, issuesByCategory, worst },
      };
    } catch (error) {
      return {
        ok: false,
        output: `建议生成失败: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  },
});

export const performanceTools = [
  analyzePerformanceTool,
  benchmarkFileTool,
  detectRegressionFromHistoryTool,
  performanceSuggestionsTool,
];
