package lease

import "math/bits"

// Seeded XXH64. The native lease gate derives its name from two seeded
// XXH64 digests of the gate path (crates/natives/src/file_lock/mod.rs), so
// the digest must match xxhash-rust bit for bit. Kept local because the
// daemon needs nothing else from a hashing module.

const (
	xxhPrime1 uint64 = 11400714785074694791
	xxhPrime2 uint64 = 14029467366897019727
	xxhPrime3 uint64 = 1609587929392839161
	xxhPrime4 uint64 = 9650029242287828579
	xxhPrime5 uint64 = 2870177450012600261
)

func xxh64(data []byte, seed uint64) uint64 {
	total := uint64(len(data))
	var h uint64
	if len(data) >= 32 {
		v1 := seed + xxhPrime1
		v1 += xxhPrime2
		v2 := seed + xxhPrime2
		v3 := seed
		v4 := seed - xxhPrime1
		for len(data) >= 32 {
			v1 = xxhRound(v1, le64(data[0:8]))
			v2 = xxhRound(v2, le64(data[8:16]))
			v3 = xxhRound(v3, le64(data[16:24]))
			v4 = xxhRound(v4, le64(data[24:32]))
			data = data[32:]
		}
		h = bits.RotateLeft64(v1, 1) + bits.RotateLeft64(v2, 7) + bits.RotateLeft64(v3, 12) + bits.RotateLeft64(v4, 18)
		h = xxhMerge(h, v1)
		h = xxhMerge(h, v2)
		h = xxhMerge(h, v3)
		h = xxhMerge(h, v4)
	} else {
		h = seed + xxhPrime5
	}
	h += total
	for len(data) >= 8 {
		h ^= xxhRound(0, le64(data[0:8]))
		h = bits.RotateLeft64(h, 27)*xxhPrime1 + xxhPrime4
		data = data[8:]
	}
	if len(data) >= 4 {
		h ^= uint64(le32(data[0:4])) * xxhPrime1
		h = bits.RotateLeft64(h, 23)*xxhPrime2 + xxhPrime3
		data = data[4:]
	}
	for _, c := range data {
		h ^= uint64(c) * xxhPrime5
		h = bits.RotateLeft64(h, 11) * xxhPrime1
	}
	h ^= h >> 33
	h *= xxhPrime2
	h ^= h >> 29
	h *= xxhPrime3
	h ^= h >> 32
	return h
}

func xxhRound(acc, input uint64) uint64 {
	acc += input * xxhPrime2
	return bits.RotateLeft64(acc, 31) * xxhPrime1
}

func xxhMerge(acc, val uint64) uint64 {
	acc ^= xxhRound(0, val)
	return acc*xxhPrime1 + xxhPrime4
}

func le64(b []byte) uint64 {
	_ = b[7]
	return uint64(b[0]) | uint64(b[1])<<8 | uint64(b[2])<<16 | uint64(b[3])<<24 |
		uint64(b[4])<<32 | uint64(b[5])<<40 | uint64(b[6])<<48 | uint64(b[7])<<56
}

func le32(b []byte) uint32 {
	_ = b[3]
	return uint32(b[0]) | uint32(b[1])<<8 | uint32(b[2])<<16 | uint32(b[3])<<24
}
