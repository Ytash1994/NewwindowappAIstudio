import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FirebaseEnvironmentConfigError } from "../src/config/firebaseEnv.ts";

const PROTECTED_PROJECT_ENTRIES = new Set([
  ".",
  "..",
  "src",
  "scripts",
  "tests",
  "public",
  ".git",
  ".github",
  "node_modules",
  "dist",
]);

function resolveRealExistingPath(targetPath: string): string {
  return fs.realpathSync(targetPath);
}

function hasPathParentRelation(parentCandidate: string, childCandidate: string): boolean {
  const normalizedParent = parentCandidate.endsWith(path.sep)
    ? parentCandidate
    : `${parentCandidate}${path.sep}`;
  return childCandidate === parentCandidate || childCandidate.startsWith(normalizedParent);
}

/**
 * PC-02: حارس حصر مسارات صارم وموحد (Path Confinement + Anti-Symlink Traversal Guard).
 *
 * يسمح حصراً بمسارين فقط لمخرجات بناء Staging:
 *   1) المسار المحدد بدقة: <realRootDir>/dist-staging
 *   2) مجلد مؤقت مباشر وفريد داخل <realTmpDir> (os.tmpdir())
 *
 * ويرفض فوراً:
 *   - المسار الفارغ أو المحتوي على null byte
 *   - جذر المشروع أو أي مجلد أب له أو لـ os.tmpdir()
 *   - os.tmpdir() نفسه أو المسارات المتداخلة داخل os.tmpdir()
 *   - جميع المجلدات المحمية: ., .., src, scripts, tests, public, .git, .github, node_modules, dist
 *   - أي مسار خارجي غير مسموح
 *   - أي رابط رمزي (Symlink) أو مكون مسار رمزي يؤدي خارج الحدود المسموحة
 */
export function assertSafeStagingOutDir(outDirArg: string, rootDir: string): string {
  if (typeof outDirArg !== "string" || outDirArg.trim().length === 0) {
    throw new FirebaseEnvironmentConfigError(
      "UNSAFE_OUTPUT_DIR",
      "تم رفض مسار مخرجات Staging (Fail-Closed): قيمة --outDir فارغة."
    );
  }

  const trimmed = outDirArg.trim();
  if (trimmed.includes("\0")) {
    throw new FirebaseEnvironmentConfigError(
      "UNSAFE_OUTPUT_DIR",
      "تم رفض مسار مخرجات Staging (Fail-Closed): يحتوي المسار على محارف غير صالحة."
    );
  }

  const realRootDir = resolveRealExistingPath(path.resolve(rootDir));
  const realTmpDir = resolveRealExistingPath(path.resolve(os.tmpdir()));
  const allowedStagingDist = path.join(realRootDir, "dist-staging");

  // رفض صريح للأسماء النسبية المحمية أو المجلدات الجذرية
  const normalizedInput = trimmed.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  const firstSegment = normalizedInput.replace(/^\.\//, "").split("/")[0];
  if (
    normalizedInput === "." ||
    normalizedInput === ".." ||
    normalizedInput === "/" ||
    PROTECTED_PROJECT_ENTRIES.has(normalizedInput) ||
    (!path.isAbsolute(trimmed) && PROTECTED_PROJECT_ENTRIES.has(firstSegment))
  ) {
    throw new FirebaseEnvironmentConfigError(
      "UNSAFE_OUTPUT_DIR",
      `تم رفض مسار مخرجات Staging المحظور (Fail-Closed): "${outDirArg}". يُسمح فقط بـ dist-staging أو مجلد مؤقت مباشر داخل os.tmpdir().`
    );
  }

  const candidateResolved = path.resolve(realRootDir, trimmed);

  // منع استهداف جذر المشروع أو os.tmpdir() نفسه أو أي مجلد أب لأي منهما
  if (
    candidateResolved === realRootDir ||
    candidateResolved === realTmpDir ||
    hasPathParentRelation(candidateResolved, realRootDir) ||
    hasPathParentRelation(candidateResolved, realTmpDir)
  ) {
    throw new FirebaseEnvironmentConfigError(
      "UNSAFE_OUTPUT_DIR",
      `تم رفض مسار مخرجات Staging الخطير (Fail-Closed): "${outDirArg}" يشير إلى جذر المشروع أو os.tmpdir() أو مجلد أب محمي.`
    );
  }

  // التحقق من عدم وجود أي Symlink عند الهدف نفسه (إذا كان موجوداً)
  let targetStat: fs.Stats | null = null;
  try {
    targetStat = fs.lstatSync(candidateResolved);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      throw new FirebaseEnvironmentConfigError(
        "UNSAFE_OUTPUT_DIR",
        `تعذر التحقق الآمن من مسار مخرجات Staging ("${outDirArg}"): ${(err as Error).message}`
      );
    }
  }

  if (targetStat) {
    if (targetStat.isSymbolicLink()) {
      throw new FirebaseEnvironmentConfigError(
        "UNSAFE_OUTPUT_DIR",
        `تم رفض مسار مخرجات Staging (Fail-Closed): المسار "${outDirArg}" هو رابط رمزي (Symlink) ويُحظر استخدامه أو حذفه لمنع Symlink Path Traversal.`
      );
    }
    if (!targetStat.isDirectory()) {
      throw new FirebaseEnvironmentConfigError(
        "UNSAFE_OUTPUT_DIR",
        `تم رفض مسار مخرجات Staging (Fail-Closed): المسار "${outDirArg}" موجود وليس مجلداً.`
      );
    }

    const parentDir = path.dirname(candidateResolved);
    const parentStat = fs.lstatSync(parentDir);
    const isRawBaseRoot =
      parentDir === path.resolve(rootDir) || parentDir === path.resolve(os.tmpdir());
    if (!isRawBaseRoot && parentStat.isSymbolicLink()) {
      throw new FirebaseEnvironmentConfigError(
        "UNSAFE_OUTPUT_DIR",
        `تم رفض مسار مخرجات Staging (Fail-Closed): المجلد الأب "${parentDir}" رابط رمزي غير مسموح.`
      );
    }

    const realCandidate = resolveRealExistingPath(candidateResolved);
    const isExactStagingDist = realCandidate === allowedStagingDist;
    const isDirectTmpChild =
      path.dirname(realCandidate) === realTmpDir &&
      realCandidate.startsWith(`${realTmpDir}${path.sep}`) &&
      realCandidate !== realTmpDir;

    if (!isExactStagingDist && !isDirectTmpChild) {
      throw new FirebaseEnvironmentConfigError(
        "UNSAFE_OUTPUT_DIR",
        `تم رفض مسار مخرجات Staging غير المسموح (Fail-Closed): "${outDirArg}". يُسمح فقط بـ "${allowedStagingDist}" أو مجلد مؤقت مباشر داخل "${realTmpDir}".`
      );
    }

    return realCandidate;
  }

  // إذا لم يكن المجلد موجوداً بعد: يجب أن يكون المجلد الأب الحقيقي هو realRootDir (لـ dist-staging فقط) أو realTmpDir (كمجلد فرعي مباشر)
  const parentDir = path.dirname(candidateResolved);
  const baseName = path.basename(candidateResolved);
  if (!baseName || baseName === "." || baseName === "..") {
    throw new FirebaseEnvironmentConfigError(
      "UNSAFE_OUTPUT_DIR",
      `تم رفض اسم مجلد مخرجات Staging غير الصالح (Fail-Closed): "${outDirArg}".`
    );
  }

  let realParentDir: string;
  try {
    const parentStat = fs.lstatSync(parentDir);
    const isRawBaseRoot =
      parentDir === path.resolve(rootDir) || parentDir === path.resolve(os.tmpdir());
    if ((!isRawBaseRoot && parentStat.isSymbolicLink()) || !parentStat.isDirectory()) {
      throw new FirebaseEnvironmentConfigError(
        "UNSAFE_OUTPUT_DIR",
        `تم رفض مسار مخرجات Staging (Fail-Closed): المجلد الأب غير صالح أو رابط رمزي لـ "${outDirArg}".`
      );
    }
    realParentDir = resolveRealExistingPath(parentDir);
  } catch (err) {
    if (err instanceof FirebaseEnvironmentConfigError) {
      throw err;
    }
    throw new FirebaseEnvironmentConfigError(
      "UNSAFE_OUTPUT_DIR",
      `تم رفض مسار مخرجات Staging (Fail-Closed): المجلد الأب غير موجود أو غير مسموح لـ "${outDirArg}".`
    );
  }

  const canonicalTarget = path.join(realParentDir, baseName);
  const isExactStagingDist =
    realParentDir === realRootDir && canonicalTarget === allowedStagingDist;
  const isDirectTmpChild =
    realParentDir === realTmpDir &&
    canonicalTarget.startsWith(`${realTmpDir}${path.sep}`) &&
    canonicalTarget !== realTmpDir;

  if (!isExactStagingDist && !isDirectTmpChild) {
    throw new FirebaseEnvironmentConfigError(
      "UNSAFE_OUTPUT_DIR",
      `تم رفض مسار مخرجات Staging غير المسموح (Fail-Closed): "${outDirArg}". يُسمح فقط بـ "${allowedStagingDist}" أو مجلد مؤقت مباشر داخل "${realTmpDir}".`
    );
  }

  return canonicalTarget;
}

/**
 * PC-02: حذف آمن ومحصور لمجلد مخرجات Staging فقط عند الفشل أو رصد تسرب.
 * يعيد التحقق الكامل من المسار وعدم كونه رابطاً رمزياً مباشرة قبل fs.rmSync.
 */
export function safeRemoveStagingOutDir(outDirArg: string, rootDir: string): boolean {
  const safePath = assertSafeStagingOutDir(outDirArg, rootDir);

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(safePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return false;
    }
    throw err;
  }

  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new FirebaseEnvironmentConfigError(
      "UNSAFE_OUTPUT_DIR",
      `تم إحباط الحذف (Fail-Closed): الهدف "${safePath}" رابط رمزي أو ليس مجلداً حقيقياً.`
    );
  }

  const realTarget = resolveRealExistingPath(safePath);
  if (realTarget !== safePath) {
    throw new FirebaseEnvironmentConfigError(
      "UNSAFE_OUTPUT_DIR",
      `تم إحباط الحذف (Fail-Closed): المسار الحقيقي (${realTarget}) لا يطابق المسار المحصور (${safePath}).`
    );
  }

  fs.rmSync(safePath, { recursive: true, force: true });
  return true;
}
