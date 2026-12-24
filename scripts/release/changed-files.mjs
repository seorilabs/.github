// 기준 커밋·태그부터 후보까지 바뀐 파일. 삭제·이름 변경은 전후 경로를 모두 돌려준다.
// null은 기준 커밋을 읽을 수 없다는 뜻이다. 권한·서버·네트워크 실패는 추정하지 않고 그대로 멈춘다.
import { spawnSync } from 'node:child_process';
import { githubJson } from '../github-rest.mjs';
import { policy } from './test-plan.mjs';

const COMPARE_FILE_LIMIT = policy.floors.compareFileLimit;
const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;

export const unlessMissing = error => { if (error?.status === 404) return null; throw error; };
export const git = (...args) => spawnSync('git', args, { encoding: 'utf8', maxBuffer: MAX_GIT_OUTPUT_BYTES });

export function localChangedFiles(ref, sourceSha) {
  const commit = git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`);
  if (commit.status !== 0) return null;
  // 한글 등 비ASCII 경로가 따옴표로 바뀌지 않도록 NUL 구분 출력을 읽는다.
  const diff = git('diff', '--name-only', '--no-renames', '-z', commit.stdout.trim(), sourceSha);
  if (diff.status !== 0) throw new Error(`CHANGED_FILES_UNREADABLE ${ref}`);
  return diff.stdout.split('\0').filter(Boolean);
}

// compare API는 변경 파일을 최대 300개만 주고, 기준이 후보의 조상이 아니면 두 커밋의 차이가 아닌 목록을 준다.
// 두 경우와 공통 조상이 없어 404인 경우에는 두 커밋의 git tree를 받아 파일 해시로 비교한다.
export async function remoteChangedFiles(repository, ref, sourceSha, request) {
  const compare = await githubJson(`/repos/${repository}/compare/${encodeURIComponent(ref)}...${sourceSha}`, request).catch(unlessMissing);
  if (['ahead', 'identical'].includes(compare?.status) && Array.isArray(compare.files) && compare.files.length < COMPARE_FILE_LIMIT) {
    return compare.files.flatMap(f => [f.filename, f.previous_filename].filter(Boolean));
  }
  const readTree = async (id, recursive) => {
    const tree = await githubJson(`/repos/${repository}/git/trees/${encodeURIComponent(id)}${recursive ? '?recursive=1' : ''}`, request);
    if (!Array.isArray(tree?.tree)) throw new Error('CHANGED_FILES_TREE_UNREADABLE');
    return tree;
  };
  const baseline = await readTree(ref, true).catch(unlessMissing);
  return baseline === null ? null : changedPaths(readTree, { id: ref, tree: baseline }, { id: sourceSha }, '');
}

// 한쪽에만 있는 폴더는 { id: null }이며 빈 폴더로 본다.
async function changedPaths(readTree, before, after, prefix) {
  const read = async (side, recursive) => side.id === null ? { truncated: false, tree: [] } : (recursive && side.tree) || readTree(side.id, recursive);
  const whole = await Promise.all([before, after].map(side => read(side, true)));
  if (whole.every(tree => !tree.truncated)) {
    return differing(whole.map(({ tree }) => tree.filter(entry => entry.type !== 'tree'))).map(({ path }) => prefix + path);
  }
  // 응답이 잘렸으면 이 폴더의 바로 아래만 읽고, 해시가 다른 하위 폴더만 내려간다.
  const level = await Promise.all([before, after].map(side => read(side, false)));
  if (level.some(tree => tree.truncated)) throw new Error('CHANGED_FILES_TREE_TRUNCATED');
  const paths = [];
  for (const { path, entries } of differing(level.map(({ tree }) => tree))) {
    const [from, to] = entries.map(entry => ({ id: entry?.type === 'tree' ? entry.sha : null }));
    if (entries.some(entry => entry && entry.type !== 'tree')) paths.push(prefix + path);
    if (from.id !== null || to.id !== null) paths.push(...await changedPaths(readTree, from, to, `${prefix}${path}/`));
  }
  return paths;
}

function differing(sides) {
  const [before, after] = sides.map(tree => new Map(tree.map(entry => [entry.path, entry])));
  return [...new Set([...before.keys(), ...after.keys()])].map(path => ({ path, entries: [before.get(path), after.get(path)] }))
    .filter(({ entries: [a, b] }) => a?.sha !== b?.sha || a?.mode !== b?.mode);
}
