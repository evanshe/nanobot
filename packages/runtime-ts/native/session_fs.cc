// Narrow N-API bridge for filesystem contracts Node does not expose.
#include <node_api.h>
#include <stdint.h>
#include <string.h>
#include <string>
#include <limits.h>
#include <wchar.h>
#include <vector>
#if defined(__linux__) || defined(__APPLE__)
#include <fcntl.h>
#include <unistd.h>
#endif
#ifdef __linux__
#include <sys/syscall.h>
#endif
#ifdef _WIN32
#include <uv.h>
#include <windows.h>
#else
#include <sys/file.h>
#include <sys/stat.h>
#include <errno.h>
#endif

static napi_value fail(napi_env env, const char* message) {
  napi_throw_error(env, nullptr, message);
  return nullptr;
}
static bool descriptor(napi_env env, napi_value input, int32_t* fd) {
  return napi_get_value_int32(env, input, fd) == napi_ok && *fd >= 0;
}
static napi_value lock(napi_env env, napi_callback_info info) {
  napi_value args[3]; size_t argc = 3; int32_t fd; bool release = false, shared = false;
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2 || !descriptor(env, args[0], &fd) || napi_get_value_bool(env, args[1], &release) != napi_ok ||
      (argc == 3 && napi_get_value_bool(env, args[2], &shared) != napi_ok))
    return fail(env, "Expected a file descriptor, unlock flag and optional shared mode");
  bool granted = true;
#ifdef _WIN32
  // File descriptors originate in Node's libuv, which can use a different
  // Windows CRT instance from this addon. Ask the owning library for the handle.
  HANDLE handle = uv_get_osfhandle(fd);
  if (handle == INVALID_HANDLE_VALUE) return fail(env, "Windows session lock descriptor is invalid");
  OVERLAPPED position = {};
  BOOL ok = release ? UnlockFileEx(handle, 0, 1, 0, &position)
    : LockFileEx(handle, (shared ? 0 : LOCKFILE_EXCLUSIVE_LOCK) | LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &position);
  if (!ok) {
    if (!release && GetLastError() == ERROR_LOCK_VIOLATION) granted = false;
    else return fail(env, "Windows session lock operation failed");
  }
#else
  if (flock(fd, release ? LOCK_UN : (shared ? LOCK_SH : LOCK_EX) | LOCK_NB) != 0) {
    if (!release && (errno == EAGAIN || errno == EWOULDBLOCK)) granted = false;
    else return fail(env, strerror(errno));
  }
#endif
  napi_value result; napi_get_boolean(env, granted, &result); return result;
}
static napi_value set_times(napi_env env, napi_callback_info info) {
  napi_value args[3]; size_t argc = 3; int32_t fd; int64_t access, modified; bool exact_access, exact_modified;
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc != 3 || !descriptor(env, args[0], &fd)
      || napi_get_value_bigint_int64(env, args[1], &access, &exact_access) != napi_ok
      || napi_get_value_bigint_int64(env, args[2], &modified, &exact_modified) != napi_ok
      || !exact_access || !exact_modified) return fail(env, "Expected exact signed 64-bit nanosecond timestamps");
#ifdef _WIN32
  const int64_t epoch = 116444736000000000LL;
  uint64_t at = (uint64_t)(access / 100 + epoch), mt = (uint64_t)(modified / 100 + epoch);
  FILETIME a = {(DWORD)at, (DWORD)(at >> 32)}, m = {(DWORD)mt, (DWORD)(mt >> 32)};
  HANDLE handle = uv_get_osfhandle(fd);
  if (handle == INVALID_HANDLE_VALUE || !SetFileTime(handle, nullptr, &a, &m))
    return fail(env, "Windows session timestamp operation failed");
#else
  struct timespec times[2]; int64_t values[2] = {access, modified};
  for (int i = 0; i < 2; ++i) {
    times[i].tv_sec = values[i] / 1000000000LL; times[i].tv_nsec = values[i] % 1000000000LL;
    if (times[i].tv_nsec < 0) { times[i].tv_sec--; times[i].tv_nsec += 1000000000L; }
  }
  if (futimens(fd, times) != 0) return fail(env, strerror(errno));
#endif
  napi_value result; napi_get_undefined(env, &result); return result;
}
static bool entry_name(napi_env env, napi_value input, std::string* value) {
  size_t size;
  if (napi_get_value_string_utf8(env, input, nullptr, 0, &size) != napi_ok || size == 0 || size > 255) return false;
  std::vector<char> buffer(size + 1);
  if (napi_get_value_string_utf8(env, input, buffer.data(), buffer.size(), &size) != napi_ok) return false;
  value->assign(buffer.data(), size);
  return *value != "." && *value != ".." && value->find_first_of("/\\") == std::string::npos && value->find('\0') == std::string::npos;
}
static napi_value publish_directory(napi_env env, napi_callback_info info) {
  napi_value args[4]; size_t argc = 4; int32_t from, to; std::string source, target;
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc != 4 || !descriptor(env, args[0], &from) || !entry_name(env, args[1], &source)
      || !descriptor(env, args[2], &to) || !entry_name(env, args[3], &target)) return fail(env, "Expected directory descriptors and literal entry names");
#ifdef __linux__
  bool published = true;
  if (syscall(SYS_renameat2, from, source.c_str(), to, target.c_str(), 1 /* RENAME_NOREPLACE */) != 0) {
    if (errno == EEXIST || errno == ENOTEMPTY) published = false;
    else return fail(env, strerror(errno));
  }
  napi_value result; napi_get_boolean(env, published, &result); return result;
#else
  return fail(env, "Atomic exclusive directory publication is verified only on Linux");
#endif
}
#ifdef _WIN32
static napi_value windows_entry(napi_env env, napi_callback_info info) {
  napi_value arg; size_t argc = 1, count;
  napi_get_cb_info(env, info, &argc, &arg, nullptr, nullptr);
  if (argc != 1 || napi_get_value_string_utf16(env, arg, nullptr, 0, &count) != napi_ok ||
      count < 3 || count > 32760) return fail(env, "Expected a bounded local Windows path");
  std::vector<char16_t> storage(count + 1);
  if (napi_get_value_string_utf16(env, arg, storage.data(), storage.size(), &count) != napi_ok ||
      storage[1] != u':' || storage[2] != u'\\') return fail(env, "Expected a local Windows drive path");
  std::wstring path(storage.begin(), storage.begin() + count);
  if (GetDriveTypeW(path.substr(0, 3).c_str()) != DRIVE_FIXED)
    return fail(env, "Private TypeScript stores require a fixed local Windows drive");
  DWORD attributes = GetFileAttributesW((L"\\\\?\\" + path).c_str());
  int32_t result = 0;
  if (attributes == INVALID_FILE_ATTRIBUTES) {
    DWORD error = GetLastError();
    if (error != ERROR_FILE_NOT_FOUND && error != ERROR_PATH_NOT_FOUND)
      return fail(env, "Windows storage path identity is unavailable");
  } else {
    result = attributes & FILE_ATTRIBUTE_REPARSE_POINT ? 2 : 1;
  }
  napi_value value; napi_create_int32(env, result, &value); return value;
}
#endif

#if defined(_WIN32) || defined(__APPLE__)
static napi_value descriptor_path(napi_env env, napi_callback_info info) {
  napi_value input; size_t argc = 1; int32_t fd;
  napi_get_cb_info(env, info, &argc, &input, nullptr, nullptr);
  if (argc != 1 || !descriptor(env, input, &fd)) return fail(env, "Expected an open file descriptor");
  napi_value result;
#ifdef _WIN32
  std::vector<wchar_t> path(32768);
  HANDLE handle = uv_get_osfhandle(fd);
  if (handle == INVALID_HANDLE_VALUE) return fail(env, "Windows file identity descriptor is invalid");
  DWORD length = GetFinalPathNameByHandleW(handle, path.data(),
                                         (DWORD)path.size(), FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (length < 7 || length >= path.size() || wcsncmp(path.data(), L"\\\\?\\", 4) != 0 || path[5] != L':')
    return fail(env, "Windows handle has no canonical local file path");
  napi_create_string_utf16(env, reinterpret_cast<const char16_t*>(path.data() + 4), length - 4, &result);
#else
  char path[PATH_MAX];
  if (fcntl(fd, F_GETPATH, path) != 0) return fail(env, "macOS descriptor path is unavailable");
  napi_create_string_utf8(env, path, NAPI_AUTO_LENGTH, &result);
#endif
  return result;
}
#endif

static napi_value init(napi_env env, napi_value exports) {
  napi_value function;
  napi_create_function(env, "lock", NAPI_AUTO_LENGTH, lock, nullptr, &function);
  napi_set_named_property(env, exports, "lock", function);
  napi_create_function(env, "setTimes", NAPI_AUTO_LENGTH, set_times, nullptr, &function);
  napi_set_named_property(env, exports, "setTimes", function);
  napi_create_function(env, "publishDirectory", NAPI_AUTO_LENGTH, publish_directory, nullptr, &function);
  napi_set_named_property(env, exports, "publishDirectory", function);
#ifdef _WIN32
  napi_create_function(env, "windowsEntry", NAPI_AUTO_LENGTH, windows_entry, nullptr, &function);
  napi_set_named_property(env, exports, "windowsEntry", function);
#endif
#if defined(_WIN32) || defined(__APPLE__)
  napi_create_function(env, "descriptorPath", NAPI_AUTO_LENGTH, descriptor_path, nullptr, &function);
  napi_set_named_property(env, exports, "descriptorPath", function);
#endif
  return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
