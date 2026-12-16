package bridge

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
)

const (
	// maxRemoteFileBytes is the hard ceiling for ReadFile regardless of caller request.
	maxRemoteFileBytes int64 = 10 << 20
	// maxHeaderLineBytes bounds each metadata line returned by the remote file helper.
	maxHeaderLineBytes = 8 << 10
)

var (
	// ErrFileNotFound means the target file does not exist on the remote host.
	ErrFileNotFound = errors.New("file not found")
	// ErrFileSymlink means the target file is a symbolic link, which is refused.
	ErrFileSymlink = errors.New("symbolic links cannot be previewed")
	// ErrFileNotRegular means the target is a directory, device, FIFO, or other non-regular file.
	ErrFileNotRegular = errors.New("only regular files can be previewed")
	// ErrFileTooLarge means the file exceeds the allowed size limit.
	ErrFileTooLarge = errors.New("file exceeds size limit")
	// ErrFilePermission means the remote host refused permission to read the file.
	ErrFilePermission = errors.New("permission denied")
	// ErrFileInvalidCwd means the agent working directory is missing or invalid on the remote host.
	ErrFileInvalidCwd = errors.New("agent working directory is unavailable")
	// ErrFileInvalidPath means the requested or resolved path is malformed.
	ErrFileInvalidPath = errors.New("invalid file path")
)

// ReadFileResult holds the canonical paths and bounded bytes read from the remote host.
type ReadFileResult struct {
	RealPath string
	RealCwd  string
	Data     []byte
}

// remoteReadFileCmd is a fixed, constant command with zero caller interpolation.
// Parameters (maxBytes, cwd, reqPath) are passed solely over stdin so filenames
// cannot influence shell parsing or execute arbitrary commands.
// Open components against pinned directory descriptors. Do not fall back to a
// separate shell check + read: that can follow a replacement symlink.
const remoteReadFileCmd = `python3 -I -S -c '
import os, stat, sys

def fail(reason):
    sys.exit("HERDR_ERR:" + reason)

limit, cwd, request = sys.stdin.buffer.read().decode("utf-8").split("\n")[:3]
limit = int(limit)
if cwd and not os.path.isdir(cwd):
    fail("invalid_cwd")
root = os.path.realpath(cwd) if cwd else ""
if "\n" in root or "\r" in root:
    fail("invalid_cwd")
target = os.path.join(root, request)
flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
try:
    parent = os.open("/", flags | os.O_DIRECTORY)
    parts = target.lstrip("/").split("/")
    for component in parts[:-1]:
        if component in ("", ".", ".."):
            fail("invalid_path")
        child = os.open(component, flags | os.O_DIRECTORY, dir_fd=parent)
        os.close(parent)
        parent = child
    name = parts[-1]
    mode = os.stat(name, dir_fd=parent, follow_symlinks=False).st_mode
    if stat.S_ISLNK(mode):
        fail("symlink")
    if not stat.S_ISREG(mode):
        fail("not_regular")
    fd = os.open(name, flags, dir_fd=parent)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode):
        fail("not_regular")
    if info.st_size > limit:
        fail("too_large")
    with os.fdopen(fd, "rb") as f:
        data = f.read(limit + 1)
    if len(data) > limit:
        fail("too_large")
except FileNotFoundError:
    fail("not_found")
except PermissionError:
    fail("permission_denied")
except NotADirectoryError:
    fail("symlink")
except OSError:
    fail("invalid_path")
out = sys.stdout.buffer
out.write((root + "\n" + target + "\n").encode("utf-8"))
out.write(data)
'`

// ReadFile reads one bounded regular file over the existing SSH connection.
// Symlinks, non-regular files, and files exceeding maxBytes are rejected on the
// remote host and again on the client side.
func (c *Client) ReadFile(ctx context.Context, cwd, reqPath string, maxBytes int64) (ReadFileResult, error) {
	if ctx.Err() != nil {
		return ReadFileResult{}, Unsent(ctx, nil)
	}
	if reqPath == "" || strings.ContainsAny(reqPath, "\x00\r\n") {
		return ReadFileResult{}, ErrFileInvalidPath
	}
	if cwd != "" && (!strings.HasPrefix(cwd, "/") || strings.ContainsAny(cwd, "\x00\r\n")) {
		return ReadFileResult{}, ErrFileInvalidCwd
	}
	if !strings.HasPrefix(reqPath, "/") && cwd == "" {
		return ReadFileResult{}, ErrFileInvalidCwd
	}
	if maxBytes <= 0 || maxBytes > maxRemoteFileBytes {
		maxBytes = maxRemoteFileBytes
	}

	s, in, err := c.start(ctx, remoteReadFileCmd, true)
	if err != nil {
		return ReadFileResult{}, err
	}
	defer s.Close()

	payload := strconv.FormatInt(maxBytes, 10) + "\n" + cwd + "\n" + reqPath + "\n"
	_, writeErr := io.WriteString(in, payload)
	closeErr := in.Close()
	if writeErr != nil {
		if ctx.Err() != nil {
			return ReadFileResult{}, ctx.Err()
		}
		return ReadFileResult{}, fmt.Errorf("write remote file request: %w", writeErr)
	}
	if closeErr != nil && ctx.Err() != nil {
		return ReadFileResult{}, ctx.Err()
	}

	realCwd, err := readBoundedLine(s.r, maxHeaderLineBytes)
	if err != nil {
		return ReadFileResult{}, finishReadFileErr(ctx, s, err)
	}
	realTarget, err := readBoundedLine(s.r, maxHeaderLineBytes)
	if err != nil {
		return ReadFileResult{}, finishReadFileErr(ctx, s, err)
	}
	if !strings.HasPrefix(realTarget, "/") {
		return ReadFileResult{}, ErrFileInvalidPath
	}
	if cwd != "" && !strings.HasPrefix(realCwd, "/") {
		return ReadFileResult{}, ErrFileInvalidCwd
	}

	data, err := io.ReadAll(io.LimitReader(s.r, maxBytes+1))
	if err != nil {
		return ReadFileResult{}, finishReadFileErr(ctx, s, err)
	}
	if int64(len(data)) > maxBytes {
		return ReadFileResult{}, ErrFileTooLarge
	}

	if waitErr := s.sess.Wait(); waitErr != nil {
		return ReadFileResult{}, classifyExit(s.stderr.String(), waitErr)
	}
	if ctx.Err() != nil {
		return ReadFileResult{}, ctx.Err()
	}
	return ReadFileResult{
		RealPath: realTarget,
		RealCwd:  realCwd,
		Data:     data,
	}, nil
}

func readBoundedLine(r *bufio.Reader, limit int) (string, error) {
	var buf []byte
	for {
		chunk, err := r.ReadSlice('\n')
		buf = append(buf, chunk...)
		if len(buf) > limit {
			return "", ErrFileInvalidPath
		}
		switch {
		case err == nil:
			return string(buf[:len(buf)-1]), nil
		case errors.Is(err, bufio.ErrBufferFull):
			continue
		default:
			return "", err
		}
	}
}

func finishReadFileErr(ctx context.Context, s *Stream, readErr error) error {
	waitErr := s.sess.Wait()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if strings.Contains(s.stderr.String(), "python3:") {
		return errors.New("file preview requires Python 3 on the connected machine")
	}
	if mapped := classifyReadFileStderr(s.stderr.String()); mapped != nil {
		return mapped
	}
	if waitErr != nil {
		return classifyExit(s.stderr.String(), waitErr)
	}
	if errors.Is(readErr, io.EOF) {
		return ErrFileNotFound
	}
	return readErr
}

func classifyReadFileStderr(stderr string) error {
	for line := range strings.SplitSeq(stderr, "\n") {
		code, ok := strings.CutPrefix(strings.TrimSpace(line), "HERDR_ERR:")
		if !ok {
			continue
		}
		code, _, _ = strings.Cut(code, ":")
		switch code {
		case "not_found":
			return ErrFileNotFound
		case "symlink":
			return ErrFileSymlink
		case "not_regular":
			return ErrFileNotRegular
		case "too_large":
			return ErrFileTooLarge
		case "permission_denied":
			return ErrFilePermission
		case "invalid_cwd":
			return ErrFileInvalidCwd
		case "invalid_path", "bad_input":
			return ErrFileInvalidPath
		}
	}
	return nil
}
