using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

// Reads bounded private memory from the unique, pinned LINE process. It never
// sends a candidate to SQLite before encrypted page-1 validation succeeds.
internal static class OfficialSourceKeyProbe {
#if READER_OFFICIAL_SOURCE_TEST
  internal static Action<CancellationToken> TestAfterFirstRead = null;
  internal static Func<long, MemoryRegion?> TestQueryRegion = null;
  internal static Func<long, byte[], int> TestReadMemory = null;
  internal static Action TestVerifyHandle = null;
#endif
  const int MaxCandidates = 10000;
  const long MaxScanBytes = 1024L * 1024 * 1024;
  const int ChunkBytes = 1024 * 1024;
  const int ProcessQueryInformation = 0x400, ProcessVmRead = 0x10;
  const uint MemCommit = 0x1000, MemPrivate = 0x20000, PageGuard = 0x100;
  [StructLayout(LayoutKind.Sequential)] internal struct MemoryRegion {
    internal IntPtr BaseAddress, AllocationBase;
    internal uint AllocationProtect;
    internal UIntPtr RegionSize;
    internal uint State, Protect, Type;
  }
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool QueryFullProcessImageNameW(IntPtr process, int flags, StringBuilder path, ref int size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError=true)] static extern UIntPtr VirtualQueryEx(IntPtr process, IntPtr address, out MemoryRegion region, UIntPtr size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool ReadProcessMemory(IntPtr process, IntPtr address, byte[] buffer, UIntPtr length, out UIntPtr read);

  internal static byte[] Find(OfficialSourceInventoryResult source, IOfficialSourceInventoryEnvironment environment,
      DateTime deadlineUtc, CancellationToken cancellation, Action<long> scanProgress = null) {
    return FindCore(source, environment, deadlineUtc, cancellation, scanProgress, null);
  }

  // The whole scan finished and no candidate decrypted page 1. Still the "key_unavailable" wire code.
  // InvalidDataException is sealed, so the distinction rides in Exception.Data.
  const string KeyNotFoundMarker = "officialKeyNotFound";
  static InvalidDataException KeyNotFound(string code = "key_unavailable") {
    InvalidDataException error = new InvalidDataException(code);
    error.Data[KeyNotFoundMarker] = true;
    return error;
  }

  // One scan, and when it finds no key, exactly one more: page 1 is re-read from disk and the process is scanned
  // again under the same deadline and cancellation. Cancellation, deadline expiry, process mismatch and source
  // changes propagate from the first scan without a second one. No loop, timer or background work.
  internal static byte[] FindWithRescan(OfficialSourceInventoryResult source, IOfficialSourceInventoryEnvironment environment,
      DateTime deadlineUtc, CancellationToken cancellation, Action<long> scanProgress = null) {
    long firstScanBytes = 0;
    Action<long> firstProgress = scanProgress == null ? (Action<long>)null : delegate(long scanned) {
      firstScanBytes = scanned; scanProgress(scanned);
    };
    try { return Find(source, environment, deadlineUtc, cancellation, firstProgress); }
    catch (InvalidDataException error) {
      if (!error.Data.Contains(KeyNotFoundMarker)) throw;
      cancellation.ThrowIfCancellationRequested();
      // Progress stays monotonic across both scans.
      Action<long> secondProgress = scanProgress == null ? (Action<long>)null : delegate(long scanned) { scanProgress(firstScanBytes + scanned); };
      return Find(source, environment, deadlineUtc, cancellation, secondProgress);
    }
  }

  // Thin entry for retained side databases: the same pinned-process scan and candidate rules, validated against the
  // supplied encrypted page 1 instead of the main database's. The pinned main source may keep changing while LINE runs.
  internal static byte[] FindForFirstPage(OfficialSourceInventoryResult source, IOfficialSourceInventoryEnvironment environment,
      byte[] suppliedFirstPage, DateTime deadlineUtc, CancellationToken cancellation) {
    if (suppliedFirstPage == null || suppliedFirstPage.Length != 4096) throw new InvalidDataException("key_unavailable");
    return FindCore(source, environment, deadlineUtc, cancellation, null, suppliedFirstPage);
  }

  static byte[] FindCore(OfficialSourceInventoryResult source, IOfficialSourceInventoryEnvironment environment,
      DateTime deadlineUtc, CancellationToken cancellation, Action<long> scanProgress, byte[] suppliedFirstPage) {
    if (source == null || environment == null) throw new InvalidDataException("key_unavailable");
    cancellation.ThrowIfCancellationRequested();
    OfficialSourceInventory.RequireSameSource(source, environment);
    byte[] firstPage = new byte[4096];
    try {
      if (suppliedFirstPage != null) Buffer.BlockCopy(suppliedFirstPage, 0, firstPage, 0, firstPage.Length);
      else using (FileStream stream = new FileStream(source.DatabasePath, FileMode.Open, FileAccess.Read,
          FileShare.ReadWrite | FileShare.Delete)) {
        int filled = 0;
        while (filled < firstPage.Length) {
          cancellation.ThrowIfCancellationRequested();
          int count = stream.Read(firstPage, filled, firstPage.Length - filled);
          if (count <= 0) throw new InvalidDataException("key_unavailable");
          filled += count;
        }
      }
      HashSet<string> seen = new HashSet<string>(StringComparer.Ordinal);
      return ScanProcess(source, environment, deadlineUtc, cancellation, scanProgress,
        delegate(byte[] window, bool startIsBoundary, bool complete, ref int candidates) {
          return ScanWindow(window, firstPage, seen, ref candidates, startIsBoundary, complete);
        }, MaxCandidates, "key_unavailable", true);
    } finally { Array.Clear(firstPage, 0, firstPage.Length); }
  }

  // Scans one window of process memory. It returns the validated secret, or null. `candidates` counts the
  // distinct candidates that were tried.
  internal delegate byte[] WindowScanner(byte[] window, bool startIsBoundary, bool complete, ref int candidates);

  // The region and chunk loop of the pinned-process scan. The caller has checked the source already.
  static byte[] ScanProcess(OfficialSourceInventoryResult source, IOfficialSourceInventoryEnvironment environment,
      DateTime deadlineUtc, CancellationToken cancellation, Action<long> scanProgress, WindowScanner scanner,
      int maxCandidates, string failureCode, bool markNotFound) {
      bool injected = false;
#if READER_OFFICIAL_SOURCE_TEST
      injected = TestQueryRegion != null && TestReadMemory != null;
#endif
      IntPtr process = injected ? IntPtr.Zero : OpenProcess(ProcessQueryInformation | ProcessVmRead, false, source.ProcessId);
      if (!injected && process == IntPtr.Zero) throw new InvalidDataException(failureCode);
      try {
        VerifyCurrentHandle(process, source, injected);
        OfficialSourceInventory.RequireSameSource(source, environment);
        Stopwatch clock = Stopwatch.StartNew();
        long scanned = 0, address = 0;
        int candidates = 0;
        bool incompleteRead = false;
#if READER_OFFICIAL_SOURCE_TEST
        bool firstRead = false;
#endif
        while (address >= 0 && address < 0x00007FFFFFFF0000L && scanned < MaxScanBytes &&
            clock.ElapsedMilliseconds < 90000 && DateTime.UtcNow < deadlineUtc && candidates < maxCandidates) {
          cancellation.ThrowIfCancellationRequested();
          MemoryRegion region = new MemoryRegion();
          if (injected) {
#if READER_OFFICIAL_SOURCE_TEST
            MemoryRegion? observed = TestQueryRegion(address);
            if (!observed.HasValue) break;
            region = observed.Value;
#endif
          } else if (VirtualQueryEx(process, new IntPtr(address), out region,
              new UIntPtr((uint)Marshal.SizeOf(typeof(MemoryRegion)))).ToUInt64() == 0) break;
          long next = checked(region.BaseAddress.ToInt64() + (long)region.RegionSize.ToUInt64());
          if (next <= address) throw new InvalidDataException(failureCode);
          uint protection = region.Protect & 0xff;
          bool readable = region.State == MemCommit && region.Type == MemPrivate &&
            (protection == 2 || protection == 4 || protection == 8 || protection == 0x20 ||
             protection == 0x40 || protection == 0x80) && (region.Protect & PageGuard) == 0;
          ulong size = region.RegionSize.ToUInt64();
          if (readable && size > 0 && size <= 128UL * 1024 * 1024) {
            byte[] carry = new byte[0];
            try {
              for (ulong offset = 0; offset < size && scanned < MaxScanBytes && candidates < maxCandidates &&
                   clock.ElapsedMilliseconds < 90000 && DateTime.UtcNow < deadlineUtc;) {
                cancellation.ThrowIfCancellationRequested();
                int length = (int)Math.Min(ChunkBytes, Math.Min(size - offset, (ulong)(MaxScanBytes - scanned)));
                byte[] buffer = new byte[length];
                byte[] window = null;
                try {
                  int count;
                  bool ok;
                  if (injected) {
#if READER_OFFICIAL_SOURCE_TEST
                    int observed = TestReadMemory(checked(region.BaseAddress.ToInt64() + (long)offset), buffer);
                    ok = observed >= 0;
                    count = Math.Min(length, Math.Abs(observed));
#else
                    throw new InvalidDataException(failureCode);
#endif
                  } else {
                    UIntPtr read;
                    ok = ReadProcessMemory(process, new IntPtr(checked(region.BaseAddress.ToInt64() + (long)offset)),
                      buffer, new UIntPtr((uint)length), out read);
                    count = (int)Math.Min((ulong)length, read.ToUInt64());
                  }
                  // A failed or short read skips bytes of this region, so the scan can no longer prove that no key exists.
                  if (!ok || count < length) incompleteRead = true;
                  if (ok && count > 0) {
                    scanned += count;
                    if (scanProgress != null) scanProgress(scanned);
#if READER_OFFICIAL_SOURCE_TEST
                    if (!firstRead && TestAfterFirstRead != null) { firstRead = true; TestAfterFirstRead(cancellation); }
#endif
                    window = new byte[carry.Length + count];
                    Buffer.BlockCopy(carry, 0, window, 0, carry.Length);
                    Buffer.BlockCopy(buffer, 0, window, carry.Length, count);
                    byte[] found = scanner(window, offset == 0, count == length && offset + (ulong)length == size,
                      ref candidates);
                    if (found != null) {
                      try {
                        cancellation.ThrowIfCancellationRequested();
                        VerifyCurrentHandle(process, source, injected);
                        OfficialSourceInventory.RequireSameSource(source, environment);
                        return found;
                      } catch { Array.Clear(found, 0, found.Length); throw; }
                    }
                    Array.Clear(carry, 0, carry.Length);
                    carry = new byte[ok && count == length ? Math.Min(128, window.Length) : 0];
                    if (carry.Length > 0) Buffer.BlockCopy(window, window.Length - carry.Length, carry, 0, carry.Length);
                  } else { Array.Clear(carry, 0, carry.Length); carry = new byte[0]; }
                } finally {
                  Array.Clear(buffer, 0, buffer.Length);
                  if (window != null) Array.Clear(window, 0, window.Length);
                }
                offset += (ulong)length;
              }
            } finally { Array.Clear(carry, 0, carry.Length); }
          }
          address = next;
        }
        // Only a scan that ran out of memory to read while the deadline still held is a "no key found" outcome
        // worth one rescan; a deadline expiry or a scan cap stays the plain error.
        if (markNotFound && DateTime.UtcNow < deadlineUtc && address >= 0 && scanned < MaxScanBytes && candidates < maxCandidates &&
            clock.ElapsedMilliseconds < 90000) {
          // The thumbnail scan reports "not found" only after every chunk was read in full.
          if (failureCode == ThumbUnavailableCode) {
            if (incompleteRead) throw new InvalidDataException(ThumbUnavailableCode);
            throw KeyNotFound(ThumbNotFoundCode);
          }
          throw KeyNotFound();
        }
        throw new InvalidDataException(failureCode);
      } finally { if (!injected) CloseHandle(process); }
  }

  const int MaxThumbCandidates = 200000;
  const int ThumbRunLength = 35;
  // "thumb_key_not_found": the scan read all memory within budget and found no key. "thumb_key_unavailable": any other cause.
  const string ThumbUnavailableCode = "thumb_key_unavailable";
  const string ThumbNotFoundCode = "thumb_key_not_found";

  // Finds the account thumbnail key in the pinned LINE process. A candidate is a maximal run of exactly 35 printable
  // ASCII characters (ASCII, or UTF-16LE) whose first 32 characters are hex. The key is the MD5 of the 35 ASCII bytes.
  // A key is valid only when it decrypts every block (AES-128-ECB, no padding) to a JPEG, PNG or GIF header.
  // It does not read the database file.
  internal static byte[] FindThumbKey(OfficialSourceInventoryResult source, IOfficialSourceInventoryEnvironment environment,
      byte[][] blocks, DateTime deadlineUtc, CancellationToken cancellation) {
    if (source == null || environment == null || blocks == null || blocks.Length < 2 || blocks.Length > 8)
      throw new InvalidDataException("thumb_key_unavailable");
    foreach (byte[] block in blocks) if (block == null || block.Length != 16) throw new InvalidDataException("thumb_key_unavailable");
    cancellation.ThrowIfCancellationRequested();
    OfficialSourceInventory.RequireSameSource(source, environment);
    HashSet<string> seen = new HashSet<string>(StringComparer.Ordinal);
    using (Aes aes = Aes.Create()) {
      aes.Mode = CipherMode.ECB;
      aes.Padding = PaddingMode.None;
      return ScanProcess(source, environment, deadlineUtc, cancellation, null,
        delegate(byte[] window, bool startIsBoundary, bool complete, ref int candidates) {
          return ScanThumbWindow(window, blocks, aes, seen, ref candidates, startIsBoundary, complete);
        }, MaxThumbCandidates, ThumbUnavailableCode, true);
    }
  }

  internal static byte[] ScanThumbWindow(byte[] window, byte[][] blocks, Aes aes, HashSet<string> seen, ref int candidates,
      bool startIsBoundary, bool complete) {
    // ASCII, stride 1: every window offset is a possible unit start.
    int runStart = -1;
    for (int i = 0; i <= window.Length && candidates < MaxThumbCandidates; i++) {
      bool printable = i < window.Length && IsPrintable(window[i]);
      if (printable) { if (runStart < 0) runStart = i; continue; }
      if (runStart < 0) continue;
      int length = i - runStart;
      bool leftKnown = runStart > 0 || startIsBoundary;
      bool rightKnown = i < window.Length || complete;
      int start = runStart;
      runStart = -1;
      if (length != ThumbRunLength || !leftKnown || !rightKnown) continue;
      byte[] found = TryThumbCandidate(window, start, 1, blocks, aes, seen, ref candidates);
      if (found != null) return found;
    }
    // UTF-16LE, stride 2: a unit is a printable byte followed by 0. Both byte parities are scanned.
    for (int parity = 0; parity < 2; parity++) {
      runStart = -1;
      for (int j = parity; j <= window.Length && candidates < MaxThumbCandidates; j += 2) {
        bool printable = j + 1 < window.Length && IsPrintable(window[j]) && window[j + 1] == 0;
        if (printable) { if (runStart < 0) runStart = j; continue; }
        if (runStart < 0) continue;
        int length = (j - runStart) / 2;
        bool leftKnown = runStart >= 2 || startIsBoundary;
        // The unit at j is a complete non-run unit only when both of its bytes are inside the window.
        bool rightKnown = j + 1 < window.Length || complete;
        int start = runStart;
        runStart = -1;
        if (length != ThumbRunLength || !leftKnown || !rightKnown) continue;
        byte[] found = TryThumbCandidate(window, start, 2, blocks, aes, seen, ref candidates);
        if (found != null) return found;
      }
    }
    return null;
  }

  static byte[] TryThumbCandidate(byte[] window, int start, int stride, byte[][] blocks, Aes aes, HashSet<string> seen,
      ref int candidates) {
    byte[] candidate = new byte[ThumbRunLength];
    byte[] key = null;
    try {
      for (int n = 0; n < ThumbRunLength; n++) {
        byte value = window[start + n * stride];
        if (n < 32 && !((value >= '0' && value <= '9') || (value >= 'a' && value <= 'f') ||
                        (value >= 'A' && value <= 'F'))) return null;
        candidate[n] = value;
      }
      byte[] digest;
      using (SHA256 hash = SHA256.Create()) digest = hash.ComputeHash(candidate);
      string signature = Convert.ToBase64String(digest);
      Array.Clear(digest, 0, digest.Length);
      if (!seen.Add(signature)) return null;
      candidates++;
      using (MD5 md5 = MD5.Create()) key = md5.ComputeHash(candidate);
      aes.Key = key;
      using (ICryptoTransform decryptor = aes.CreateDecryptor()) {
        foreach (byte[] block in blocks) {
          byte[] decrypted = decryptor.TransformFinalBlock(block, 0, 16);
          bool valid = decrypted.Length == 16 && IsImageHeader(decrypted);
          Array.Clear(decrypted, 0, decrypted.Length);
          if (!valid) {
            Array.Clear(key, 0, key.Length);
            return null;
          }
        }
      }
      byte[] result = key;
      key = null;
      return result;
    } finally {
      Array.Clear(candidate, 0, candidate.Length);
      if (key != null) Array.Clear(key, 0, key.Length);
    }
  }

  static bool IsImageHeader(byte[] plain) {
    return (plain[0] == 0xFF && plain[1] == 0xD8 && plain[2] == 0xFF) ||
      (plain[0] == 0x89 && plain[1] == 0x50 && plain[2] == 0x4E && plain[3] == 0x47) ||
      (plain[0] == (byte)'G' && plain[1] == (byte)'I' && plain[2] == (byte)'F' && plain[3] == (byte)'8');
  }
  static bool IsPrintable(byte value) { return value >= 0x21 && value <= 0x7E; }

  static void VerifyCurrentHandle(IntPtr process, OfficialSourceInventoryResult source, bool injected) {
    if (injected) {
#if READER_OFFICIAL_SOURCE_TEST
      if (TestVerifyHandle != null) TestVerifyHandle();
#endif
    } else VerifyHandle(process, source);
  }

  static void VerifyHandle(IntPtr process, OfficialSourceInventoryResult source) {
    StringBuilder image = new StringBuilder(32768);
    int size = image.Capacity;
    long creation, exit, kernel, user;
    if (!QueryFullProcessImageNameW(process, 0, image, ref size) ||
        !String.Equals(Path.GetFullPath(image.ToString()), source.ExecutablePath, StringComparison.OrdinalIgnoreCase) ||
        !GetProcessTimes(process, out creation, out exit, out kernel, out user) ||
        creation != source.ProcessCreationTime) throw new InvalidDataException("source_changed");
  }

  internal static byte[] ScanWindow(byte[] window, byte[] firstPage, HashSet<string> seen, ref int candidates,
      bool startIsBoundary, bool complete) {
    foreach (int stride in new int[] { 1, 2 }) {
      for (int i = 0; i + stride * 32 <= window.Length && candidates < MaxCandidates; i++) {
        int end = i + stride * 32;
        if ((!startIsBoundary && i < stride) || (!complete && end >= window.Length)) continue;
        if (stride == 1) {
          if ((i > 0 && IsAlnum(window[i - 1])) || (end < window.Length && IsAlnum(window[end]))) continue;
        } else {
          if ((i >= 2 && window[i - 1] == 0 && IsAlnum(window[i - 2])) ||
              (end + 1 < window.Length && window[end + 1] == 0 && IsAlnum(window[end]))) continue;
        }
        byte[] candidate = new byte[32];
        bool plausible = true;
        for (int n = 0; n < 32; n++) {
          byte value = window[i + n * stride];
          if (!((value >= '0' && value <= '9') || (value >= 'a' && value <= 'f') ||
                (value >= 'A' && value <= 'F')) || (stride == 2 && window[i + n * stride + 1] != 0)) {
            plausible = false; break;
          }
          candidate[n] = value;
        }
        if (!plausible) { Array.Clear(candidate, 0, candidate.Length); continue; }
        byte[] digest;
        using (SHA256 hash = SHA256.Create()) digest = hash.ComputeHash(candidate);
        string signature = Convert.ToBase64String(digest);
        Array.Clear(digest, 0, digest.Length);
        if (!seen.Add(signature)) { Array.Clear(candidate, 0, candidate.Length); continue; }
        candidates++;
        if (LineEncryptedPageValidator.FirstPageValid(firstPage, candidate)) return candidate;
        Array.Clear(candidate, 0, candidate.Length);
      }
    }
    return null;
  }
  static bool IsAlnum(byte value) {
    return (value >= '0' && value <= '9') || (value >= 'a' && value <= 'z') ||
      (value >= 'A' && value <= 'Z');
  }
}
