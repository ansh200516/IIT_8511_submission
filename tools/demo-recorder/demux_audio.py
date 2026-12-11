"""Separates two MediaRecorder WebM streams whose 500 ms chunks were pushed into one array.

    python3 -I demux_audio.py <mixed.webm> <clean.webm>

A recorder that was never stopped (stream A, no header in the file) kept pushing its chunks into the
array of the next recorder (stream B, which starts with the EBML header). Chrome ends a chunk right
after the first muxer write that follows the timeslice deadline, and libwebm writes an element's ID
byte by byte, so every chunk ends with the first byte of that stream's next element (a3 for a
SimpleBlock, 1f for a Cluster). The two streams are told apart by their block timecodes.
"""
import sys
from pathlib import Path

CLUSTER_REST = bytes.fromhex("43b675")
EBML = bytes.fromhex("1a45dfa3")


class Stream:
    def __init__(self, name):
        self.name = name
        self.pending = None  # first byte of the element this stream is in the middle of
        self.unknown = False  # stream A at the start of a file: its pending byte was in an array that is gone
        self.cluster = None  # absolute timecode of the current cluster (ms)
        self.last = None  # relative timecode of the last block in the current cluster
        self.last_abs = None
        self.out = []  # byte strings, in order
        self.blocks = 0
        self.started = False

    def snapshot(self):
        return (self.pending, self.unknown, self.cluster, self.last, self.last_abs, len(self.out), self.blocks, self.started)

    def restore(self, saved):
        self.pending, self.unknown, self.cluster, self.last, self.last_abs, length, self.blocks, self.started = saved
        del self.out[length:]


def vint(data, pos):
    """EBML size: (value, length) or (None, length) when the size is unknown."""
    first = data[pos]
    length = 1
    mask = 0x80
    while length <= 8 and not first & mask:
        mask >>= 1
        length += 1
    if length > 8 or pos + length > len(data):
        raise ValueError("bad vint")
    value = first & (mask - 1)
    ones = value == mask - 1
    for b in data[pos + 1:pos + length]:
        value = (value << 8) | b
        ones = ones and b == 0xFF
    return (None if ones else value), length


NEXT_FIRST = (0xA3, 0x1F, 0x1C, 0x12, 0xEC)


def element_after_first_byte(data, pos, stream):
    """The rest of the element whose first byte the stream already has: (end, kind, info, first) or None."""
    n = len(data)
    for first in ((0xA3, 0x1F) if stream.unknown else (stream.pending,)):
        parsed = None
        try:
            if first == 0xA3:
                size, length = vint(data, pos)
                p = pos + length
                if size is not None and size >= 4 and p + size <= n and data[p] == 0x81 and data[p + 3] == 0x80:
                    rel = int.from_bytes(data[p + 1:p + 3], "big", signed=True)
                    if stream.last is not None:
                        fits = 40 <= rel - stream.last <= 80
                    elif stream.cluster is not None:
                        fits = 0 <= rel <= 5
                    else:
                        fits = True
                    if fits:
                        parsed = (p + size, "block", rel, first)
            elif first == 0x1F:
                if data[pos:pos + 3] == CLUSTER_REST:
                    size, length = vint(data, pos + 3)
                    p = pos + 3 + length
                    if size is None and data[p] == 0xE7:
                        tsize, tlen = vint(data, p + 1)
                        p += 1 + tlen
                        if tsize is not None and tsize <= 8 and p + tsize <= n:
                            abs_tc = int.from_bytes(data[p:p + tsize], "big")
                            if stream.last_abs is None or stream.last_abs + 30 <= abs_tc <= stream.last_abs + 5000:
                                parsed = (p + tsize, "cluster", abs_tc, first)
            elif first is not None and 0x10 <= first <= 0x1F:
                # Any other four-byte-ID element with a known size (cues, tags): kept whole
                size, length = vint(data, pos + 3)
                if size is not None and pos + 3 + length + size <= n:
                    parsed = (pos + 3 + length + size, "other", None, first)
        except (IndexError, ValueError):
            parsed = None
        if parsed and (parsed[0] == n or data[parsed[0]] in NEXT_FIRST):
            return parsed
    return None


def accept(stream, data, pos, parsed):
    end, kind, info, first = parsed
    stream.out.append(bytes([first]) + data[pos:end])
    if kind == "block":
        stream.last = info
        if stream.cluster is not None:
            stream.last_abs = stream.cluster + info
        stream.blocks += 1
    elif kind == "cluster":
        stream.cluster = info
        stream.last = None
        stream.last_abs = info - 1 if stream.last_abs is None else stream.last_abs
    stream.pending = None
    stream.unknown = False
    return end


def header(data, pos, stream):
    """Stream B's opening: EBML header, Segment (unknown size), then sized elements up to the first Cluster."""
    start = pos
    size, length = vint(data, pos + 4)
    pos += 4 + length + size
    if data[pos:pos + 4] != bytes.fromhex("18538067"):
        raise ValueError("no Segment after the EBML header")
    _, length = vint(data, pos + 4)
    pos += 4 + length
    while data[pos] not in (0x1F, 0xA3):
        first = data[pos]
        id_len = 1 if first & 0x80 else 2 if first & 0x40 else 3 if first & 0x20 else 4
        size, length = vint(data, pos + id_len)
        pos += id_len + length + size
    stream.out.append(data[start:pos])
    stream.started = True
    return pos


def demux(data):
    a, b = Stream("A"), Stream("B")
    streams = {"A": a, "B": b}
    n = len(data)
    a.unknown = True
    if data[:4] == EBML:
        pos, cur = header(data, 0, b), b
    else:
        pos, cur = 0, a
    # Where both streams could go on, the current one is tried first; a dead end comes back here
    choices = []
    backtracks = 0
    while pos < n:
        other = b if cur is a else a
        if cur.pending is None and not cur.unknown:
            cur.pending = data[pos]
            pos += 1
            if pos >= n:
                break
        mine = element_after_first_byte(data, pos, cur)
        theirs = None
        if other.pending is not None or other.unknown:
            theirs = element_after_first_byte(data, pos, other)
        elif other is b and not b.started and data[pos:pos + 4] == EBML:
            pos, cur = header(data, pos, b), b
            continue
        if mine and theirs:
            choices.append((pos, cur.name, a.snapshot(), b.snapshot()))
        if mine:
            pos = accept(cur, data, pos, mine)
        elif theirs:
            cur = other
            pos = accept(cur, data, pos, theirs)
        elif choices:
            pos, name, saved_a, saved_b = choices.pop()
            a.restore(saved_a)
            b.restore(saved_b)
            cur = b if name == "A" else a
            pos = accept(cur, data, pos, element_after_first_byte(data, pos, cur))
            backtracks += 1
        else:
            raise ValueError(f"lost sync at byte {pos} of {n} (in stream {cur.name}, pending {cur.pending}, other pending {other.pending})")
    return a, b, backtracks


def main():
    source, target = Path(sys.argv[1]), Path(sys.argv[2])
    a, b, backtracks = demux(source.read_bytes())
    target.write_bytes(b"".join(b.out))
    print(f"{source.parent.name}: stream B {b.blocks} blocks to {b.last_abs} ms; stream A {a.blocks} blocks; backtracks {backtracks}")


main()
