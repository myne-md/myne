// SPDX-License-Identifier: AGPL-3.0-only

//! The ONE hand-rolled canonical-JSON reader every in-crate decoder shares
//! (`docs/spec/protocol.md` § 9.5.2).
//!
//! The tree + recursive parser used to exist twice, byte for byte, in
//! [`crate::saved_view`] and [`crate::paired_extension`] — the second copy carried
//! a comment saying it was "kept independent so the two codecs cannot silently
//! diverge", which is the opposite of what an independent copy of a *parser* buys.
//! A reader has no per-family policy: escaping, brace balancing, the float ban and
//! the trailing-junk rule are one contract, and two copies of it are two chances to
//! accept a document the other refuses. So the contract lives here, once.
//!
//! What is per-family, and therefore stays at the call site:
//!
//! - **the accepted number range.** [`NumberMode::Signed`] (the strict default)
//!   refuses any token outside `i64` while parsing, which is what
//!   [`crate::saved_view`] has always done; [`NumberMode::Magnitude`] accepts a
//!   `u64` magnitude and DROPS a leading `-`, which is what
//!   [`crate::paired_extension`] has always done for its forward-compat unknown
//!   fields. Neither behaviour is a policy the other family wants, so the mode is a
//!   constructor argument rather than a shared constant.
//! - **the nesting limit.** [`MAX_JSON_DEPTH`] is the default; a family whose value
//!   is exactly two levels deep passes its own, smaller bound
//!   ([`JsonParser::with_max_depth`]).
//! - **the error type.** This module reports [`JsonError`], and each caller maps it
//!   into its own closed error enum. Both maps are total because the two arms are
//!   the only two facts the reader can establish: the bytes are damaged, or the
//!   top-level value is the wrong shape.
//!
//! No dependency is pulled in for this: the tree holds only what a canonical-JSON
//! value in this protocol needs, and `serde_json` would bring a general number model
//! (floats) that § 9.5.2 forbids.

use alloc::string::String;
use alloc::vec::Vec;

/// Maximum JSON nesting depth the parser accepts by default: 64.
///
/// The input is AEAD-authenticated and bounded by the per-blob plaintext cap, so
/// this is cheap defense-in-depth against a pathologically-nested blob rather than
/// an adversarial limit. It is also the bound [`crate::saved_view`] applies to its
/// own recursive `FilterNode` decode, which no document can now exceed, since a
/// filter node is a JSON object inside the tree.
pub(crate) const MAX_JSON_DEPTH: usize = 64;

/// The two facts the reader can establish, mapped by each caller into its own
/// closed error enum.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum JsonError {
    /// The bytes are not well-formed canonical JSON: bad structure, a forbidden
    /// float, trailing junk, a bad escape, or over-deep nesting.
    Malformed,
    /// The top-level value parsed, and it is not the shape the entry point
    /// requires (an array, where an array is required).
    WrongType,
}

/// Which number tokens the parser accepts, and the range it guarantees to the
/// caller. The value retains the sign in either mode; the mode decides only what
/// the token must fit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum NumberMode {
    /// The token must fit `i64` with its sign, or it is [`JsonError::Malformed`] —
    /// the strict reader, for a document whose every integer is read.
    Signed,
    /// The token's magnitude must fit `u64`; a leading `-` is parsed past and NOT
    /// retained for interpretation ([`JsonNumber::magnitude_u64`]), which is the
    /// forward-compat reader's rule for a field it does not understand.
    Magnitude,
}

/// A JSON number, retained as the parser saw it: a sign and a decimal magnitude.
///
/// Two accessors rather than one field because the two number modes read it
/// differently, and folding them into a single `i64` would either refuse a
/// `u64`-magnitude token the forward-compat reader accepts today or silently
/// reinterpret it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct JsonNumber {
    negative: bool,
    magnitude: u64,
}

impl JsonNumber {
    /// The value as an `i64`, or `None` when it does not fit.
    ///
    /// Under [`NumberMode::Signed`] this is always `Some`: a token outside `i64` is
    /// refused while parsing. `i64::MIN` is representable from a magnitude of
    /// `2^63`, which is why the negation is not a plain `-` on a converted `i64`.
    pub(crate) fn as_i64(&self) -> Option<i64> {
        if self.negative {
            if self.magnitude == (i64::MAX as u64) + 1 {
                return Some(i64::MIN);
            }
            i64::try_from(self.magnitude).ok().map(|v| -v)
        } else {
            i64::try_from(self.magnitude).ok()
        }
    }

    /// The magnitude with the sign dropped — the forward-compat reader's view of a
    /// field it only passes along.
    pub(crate) fn magnitude_u64(&self) -> u64 {
        self.magnitude
    }
}

/// A minimal, dependency-free JSON value tree — only what this protocol's
/// canonical-JSON documents need.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum JsonValue {
    Bool(bool),
    Number(JsonNumber),
    Str(String),
    Array(Vec<JsonValue>),
    Object(Vec<(String, JsonValue)>),
    Null,
}

/// A recursive canonical-JSON reader over a byte slice.
pub(crate) struct JsonParser<'a> {
    b: &'a [u8],
    i: usize,
    depth: usize,
    max_depth: usize,
    numbers: NumberMode,
}

impl<'a> JsonParser<'a> {
    /// The strict reader: [`NumberMode::Signed`], [`MAX_JSON_DEPTH`].
    pub(crate) fn new(b: &'a [u8]) -> Self {
        Self {
            b,
            i: 0,
            depth: 0,
            max_depth: MAX_JSON_DEPTH,
            numbers: NumberMode::Signed,
        }
    }

    /// The forward-compat reader: [`NumberMode::Magnitude`], [`MAX_JSON_DEPTH`].
    pub(crate) fn new_magnitude_numbers(b: &'a [u8]) -> Self {
        Self {
            numbers: NumberMode::Magnitude,
            ..Self::new(b)
        }
    }

    /// The same reading, with a caller-supplied nesting bound.
    pub(crate) fn with_max_depth(mut self, max_depth: usize) -> Self {
        self.max_depth = max_depth;
        self
    }

    /// Bytes consumed so far — the cursor position an embedding codec (a sibling
    /// `vault.prefs`-embedded array family) advances past.
    pub(crate) fn consumed(&self) -> usize {
        self.i
    }

    /// Refuse any non-whitespace after the value just parsed.
    pub(crate) fn expect_end(&mut self) -> Result<(), JsonError> {
        self.skip_ws();
        if self.i != self.b.len() {
            return Err(JsonError::Malformed);
        }
        Ok(())
    }

    /// Parse a top-level JSON array, returning each element's value AND its
    /// byte span in the INPUT — what a caller needs to keep an element it
    /// cannot decode verbatim, without a generic canonical serialiser (which
    /// this codec does not have, and inventing one would re-write exactly the
    /// fields the caller could not represent).
    ///
    /// A non-array top level reports [`JsonError::WrongType`] once the value
    /// parses, matching `parse_saved_views_array`'s pinned contract (the
    /// `saved-view` vector family pins `non-array-top-level` as `wrong_type`),
    /// while damaged bytes still report `Malformed`.
    pub(crate) fn parse_top_level_array_spanned(
        &mut self,
    ) -> Result<Vec<(JsonValue, usize, usize)>, JsonError> {
        self.skip_ws();
        if self.b.get(self.i) != Some(&b'[') {
            self.parse_value()?;
            return Err(JsonError::WrongType);
        }
        self.parse_array_spanned()
    }

    fn parse_array_spanned(&mut self) -> Result<Vec<(JsonValue, usize, usize)>, JsonError> {
        self.enter()?;
        self.i += 1; // consume '['
        let mut out: Vec<(JsonValue, usize, usize)> = Vec::new();
        self.skip_ws();
        if self.b.get(self.i) == Some(&b']') {
            self.i += 1;
            self.depth -= 1;
            return Ok(out);
        }
        loop {
            // The span brackets the VALUE, not the separator whitespace, so a
            // retained element re-emits without the padding a pretty-printed
            // input carried.
            self.skip_ws();
            let start = self.i;
            let val = self.parse_value()?;
            let end = self.i;
            out.push((val, start, end));
            self.skip_ws();
            match self.b.get(self.i) {
                Some(&b',') => self.i += 1,
                Some(&b']') => {
                    self.i += 1;
                    break;
                }
                _ => return Err(JsonError::Malformed),
            }
        }
        self.depth -= 1;
        Ok(out)
    }

    fn skip_ws(&mut self) {
        while matches!(self.b.get(self.i), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.i += 1;
        }
    }

    pub(crate) fn parse_value(&mut self) -> Result<JsonValue, JsonError> {
        self.skip_ws();
        match self.b.get(self.i) {
            Some(b'{') => self.parse_object(),
            Some(b'[') => self.parse_array(),
            Some(b'"') => Ok(JsonValue::Str(self.parse_string()?)),
            Some(b't') | Some(b'f') => self.parse_bool(),
            Some(b'n') => self.parse_null(),
            Some(b'-') | Some(b'0'..=b'9') => self.parse_number(),
            _ => Err(JsonError::Malformed),
        }
    }

    fn enter(&mut self) -> Result<(), JsonError> {
        self.depth += 1;
        if self.depth > self.max_depth {
            return Err(JsonError::Malformed);
        }
        Ok(())
    }

    fn parse_object(&mut self) -> Result<JsonValue, JsonError> {
        self.enter()?;
        self.i += 1; // consume '{'
        let mut out: Vec<(String, JsonValue)> = Vec::new();
        self.skip_ws();
        if self.b.get(self.i) == Some(&b'}') {
            self.i += 1;
            self.depth -= 1;
            return Ok(JsonValue::Object(out));
        }
        loop {
            self.skip_ws();
            if self.b.get(self.i) != Some(&b'"') {
                return Err(JsonError::Malformed);
            }
            let key = self.parse_string()?;
            self.skip_ws();
            if self.b.get(self.i) != Some(&b':') {
                return Err(JsonError::Malformed);
            }
            self.i += 1;
            let val = self.parse_value()?;
            out.push((key, val));
            self.skip_ws();
            match self.b.get(self.i) {
                Some(&b',') => self.i += 1,
                Some(&b'}') => {
                    self.i += 1;
                    break;
                }
                _ => return Err(JsonError::Malformed),
            }
        }
        self.depth -= 1;
        Ok(JsonValue::Object(out))
    }

    fn parse_array(&mut self) -> Result<JsonValue, JsonError> {
        self.enter()?;
        self.i += 1; // consume '['
        let mut out: Vec<JsonValue> = Vec::new();
        self.skip_ws();
        if self.b.get(self.i) == Some(&b']') {
            self.i += 1;
            self.depth -= 1;
            return Ok(JsonValue::Array(out));
        }
        loop {
            let val = self.parse_value()?;
            out.push(val);
            self.skip_ws();
            match self.b.get(self.i) {
                Some(&b',') => self.i += 1,
                Some(&b']') => {
                    self.i += 1;
                    break;
                }
                _ => return Err(JsonError::Malformed),
            }
        }
        self.depth -= 1;
        Ok(JsonValue::Array(out))
    }

    fn parse_string(&mut self) -> Result<String, JsonError> {
        self.i += 1; // consume opening '"'
        let mut buf: Vec<u8> = Vec::new();
        loop {
            let c = *self.b.get(self.i).ok_or(JsonError::Malformed)?;
            self.i += 1;
            match c {
                b'"' => break,
                b'\\' => {
                    let e = *self.b.get(self.i).ok_or(JsonError::Malformed)?;
                    self.i += 1;
                    match e {
                        b'"' => buf.push(b'"'),
                        b'\\' => buf.push(b'\\'),
                        b'/' => buf.push(b'/'),
                        b'b' => buf.push(0x08),
                        b'f' => buf.push(0x0c),
                        b'n' => buf.push(b'\n'),
                        b'r' => buf.push(b'\r'),
                        b't' => buf.push(b'\t'),
                        b'u' => {
                            let cp = self.parse_hex4()?;
                            // A lone surrogate has no `char`, so `\ud83d\ude00` written as
                            // two escapes is refused rather than folded: the encoder never
                            // emits that form (it writes the code point as UTF-8), and a
                            // reader that half-decoded it would round-trip to other bytes.
                            let ch = char::from_u32(cp as u32).ok_or(JsonError::Malformed)?;
                            let mut tmp = [0u8; 4];
                            buf.extend_from_slice(ch.encode_utf8(&mut tmp).as_bytes());
                        }
                        _ => return Err(JsonError::Malformed),
                    }
                }
                _ => buf.push(c),
            }
        }
        String::from_utf8(buf).map_err(|_| JsonError::Malformed)
    }

    fn parse_hex4(&mut self) -> Result<u16, JsonError> {
        let mut v: u16 = 0;
        for _ in 0..4 {
            let c = *self.b.get(self.i).ok_or(JsonError::Malformed)?;
            self.i += 1;
            let d = match c {
                b'0'..=b'9' => c - b'0',
                b'a'..=b'f' => c - b'a' + 10,
                b'A'..=b'F' => c - b'A' + 10,
                _ => return Err(JsonError::Malformed),
            };
            v = v * 16 + d as u16;
        }
        Ok(v)
    }

    fn parse_number(&mut self) -> Result<JsonValue, JsonError> {
        let negative = self.b.get(self.i) == Some(&b'-');
        if negative {
            self.i += 1;
        }
        let digit_start = self.i;
        let mut magnitude: u64 = 0;
        while let Some(&c) = self.b.get(self.i) {
            if !c.is_ascii_digit() {
                break;
            }
            magnitude = magnitude
                .checked_mul(10)
                .and_then(|v| v.checked_add((c - b'0') as u64))
                .ok_or(JsonError::Malformed)?;
            self.i += 1;
        }
        if self.i == digit_start {
            return Err(JsonError::Malformed);
        }
        // Float ban (§ 9.5.2): a fractional / exponent marker rejects.
        if matches!(self.b.get(self.i), Some(b'.') | Some(b'e') | Some(b'E')) {
            return Err(JsonError::Malformed);
        }
        let n = JsonNumber {
            negative,
            magnitude,
        };
        // The strict reader's range check, made WHILE parsing so a document carrying
        // an out-of-`i64` number under an unknown key is still refused rather than
        // accepted-and-ignored. The forward-compat reader keeps the magnitude.
        if self.numbers == NumberMode::Signed && n.as_i64().is_none() {
            return Err(JsonError::Malformed);
        }
        Ok(JsonValue::Number(n))
    }

    fn parse_bool(&mut self) -> Result<JsonValue, JsonError> {
        if self.b[self.i..].starts_with(b"true") {
            self.i += 4;
            Ok(JsonValue::Bool(true))
        } else if self.b[self.i..].starts_with(b"false") {
            self.i += 5;
            Ok(JsonValue::Bool(false))
        } else {
            Err(JsonError::Malformed)
        }
    }

    fn parse_null(&mut self) -> Result<JsonValue, JsonError> {
        if self.b[self.i..].starts_with(b"null") {
            self.i += 4;
            Ok(JsonValue::Null)
        } else {
            Err(JsonError::Malformed)
        }
    }
}

/// The first member named `key`, in document order. Duplicate keys are legal JSON
/// and this reader keeps both, so "first" is the whole rule: a canonical encoder
/// never emits a duplicate, and a reader that scanned for the last would depend on
/// order across two codecs that do not agree on it.
pub(crate) fn find<'a>(obj: &'a [(String, JsonValue)], key: &str) -> Option<&'a JsonValue> {
    obj.iter().find(|(k, _)| k == key).map(|(_, v)| v)
}

#[cfg(test)]
#[cfg_attr(coverage_nightly, coverage(off))]
mod tests {
    use super::*;
    use crate::paired_extension::{parse_paired_extensions_array, PairedExtensionParseError};
    use crate::saved_view::{canonical_decode_saved_view, SavedViewParseError};
    use alloc::string::ToString;
    use alloc::vec;

    fn parse(bytes: &[u8]) -> Result<JsonValue, JsonError> {
        let mut p = JsonParser::new(bytes);
        let v = p.parse_value()?;
        p.expect_end()?;
        Ok(v)
    }

    fn number(bytes: &[u8]) -> JsonNumber {
        match parse(bytes) {
            Ok(JsonValue::Number(n)) => n,
            other => panic!("expected a number, got {other:?}"),
        }
    }

    // ---- accepted inputs ---------------------------------------------------

    /// Every escape form the canonical encoder can emit, decoded back to the exact
    /// code points. The encoder half is `crate::canonical_json::push_json_string`;
    /// this pins the reader against it, with the reader's own surface.
    #[test]
    fn decodes_every_escape_the_encoder_emits() {
        let doc = br#""a\"b\\c\/d\be\ff\ng\rh\ti\u00e9\u0041""#;
        let Ok(JsonValue::Str(s)) = parse(doc) else {
            panic!("escape document must parse");
        };
        assert_eq!(s, "a\"b\\c/d\u{8}e\u{c}f\ng\rh\ti\u{e9}A");
    }

    /// Nested objects and arrays, with whitespace in every legal position: the tree
    /// keeps document order and no whitespace.
    #[test]
    fn decodes_nested_containers_and_skips_whitespace() {
        let doc = b" \n\t{ \"b\" : [ 1 , true , null , {\"c\":false} ] , \"a\" : \"x\" } \r\n";
        let Ok(JsonValue::Object(members)) = parse(doc) else {
            panic!("object document must parse");
        };
        assert_eq!(members.len(), 2);
        assert_eq!(members[0].0, "b", "document order is preserved");
        assert_eq!(find(&members, "a"), Some(&JsonValue::Str("x".to_string())));
        let Some(JsonValue::Array(items)) = find(&members, "b") else {
            panic!("b must be an array");
        };
        assert_eq!(items.len(), 4);
        assert_eq!(items[1], JsonValue::Bool(true));
        assert_eq!(items[2], JsonValue::Null);
    }

    /// An empty document value of each container shape is legal.
    #[test]
    fn accepts_empty_containers() {
        assert_eq!(parse(b"[]"), Ok(JsonValue::Array(vec![])));
        assert_eq!(parse(b"{}"), Ok(JsonValue::Object(vec![])));
    }

    /// The strict reader's integer range: `i64::MIN` is reachable from a `2^63`
    /// magnitude, and the sign survives.
    #[test]
    fn strict_numbers_cover_the_whole_i64_range() {
        assert_eq!(number(b"-9223372036854775808").as_i64(), Some(i64::MIN));
        assert_eq!(number(b"9223372036854775807").as_i64(), Some(i64::MAX));
        assert_eq!(number(b"-1").as_i64(), Some(-1));
        assert_eq!(number(b"0").as_i64(), Some(0));
        assert_eq!(number(b"-0").as_i64(), Some(0));
    }

    /// The forward-compat reader keeps the magnitude and DROPS the sign, which is
    /// what `paired_extension`'s unknown-field tolerance has always done.
    #[test]
    fn magnitude_numbers_drop_the_sign_and_keep_u64_range() {
        let mut p = JsonParser::new_magnitude_numbers(b"18446744073709551615");
        let Ok(JsonValue::Number(n)) = p.parse_value() else {
            panic!("u64::MAX must parse in magnitude mode");
        };
        assert_eq!(n.magnitude_u64(), u64::MAX);
        let mut p = JsonParser::new_magnitude_numbers(b"-42");
        let Ok(JsonValue::Number(n)) = p.parse_value() else {
            panic!("a signed token must parse in magnitude mode");
        };
        assert_eq!(
            n.magnitude_u64(),
            42,
            "the sign is parsed past, not applied"
        );
    }

    /// The nesting bound is inclusive: a value nested exactly `max_depth` deep
    /// parses, one deeper does not.
    #[test]
    fn the_nesting_bound_is_inclusive() {
        let nested = |depth: usize| {
            let mut doc = vec![b'['; depth];
            doc.resize(depth * 2, b']');
            doc
        };
        assert!(JsonParser::new(&nested(MAX_JSON_DEPTH))
            .parse_value()
            .is_ok());
        assert_eq!(
            JsonParser::new(&nested(MAX_JSON_DEPTH + 1)).parse_value(),
            Err(JsonError::Malformed)
        );
        // A caller-supplied bound is honoured, which is how a two-level payload gets
        // the smaller limit it had before the reader was shared.
        assert_eq!(
            JsonParser::new(&nested(3)).with_max_depth(2).parse_value(),
            Err(JsonError::Malformed)
        );
        assert!(JsonParser::new(&nested(2))
            .with_max_depth(2)
            .parse_value()
            .is_ok());
    }

    // ---- refusals ----------------------------------------------------------

    /// The § 9.5.2 float ban covers both spellings, in both number modes, and it is
    /// checked before the digits are interpreted.
    #[test]
    fn refuses_every_float_spelling() {
        for doc in [
            &b"1.5"[..],
            b"-1.5",
            b"1e5",
            b"1E5",
            b"1.0e-3",
            b"[-1.5]",
            b"[1e]",
        ] {
            assert_eq!(parse(doc), Err(JsonError::Malformed), "{doc:?}");
            assert_eq!(
                JsonParser::new_magnitude_numbers(doc).parse_value(),
                Err(JsonError::Malformed),
                "{doc:?} in magnitude mode"
            );
        }
    }

    /// Structural damage: truncated values, bad literals, a bare `-`, and a value
    /// that runs out of bytes.
    #[test]
    fn refuses_truncated_and_ill_formed_values() {
        for doc in [
            &b""[..],
            b"[",
            b"{",
            b"{\"a\"",
            b"{\"a\":",
            b"{\"a\" 1}",
            b"{a:1}",
            b"[1,]",
            b"{\"a\":1,}",
            b"[-]",
            b"[tru]",
            b"[nul]",
            b"[fals]",
            b"\"unterminated",
            b"[\"a\" \"b\"]",
        ] {
            assert_eq!(parse(doc), Err(JsonError::Malformed), "{doc:?}");
        }
    }

    /// A bad escape is Malformed in both modes, and an escape that would need two
    /// code units (a surrogate pair) is refused rather than half-decoded.
    #[test]
    fn refuses_unknown_escapes_and_surrogate_pairs() {
        for doc in [
            &br#""\q""#[..],
            br#""\u00""#,
            br#""\uZZZZ""#,
            br#""\ud83d\ude00""#,
        ] {
            assert_eq!(parse(doc), Err(JsonError::Malformed), "{doc:?}");
        }
    }

    /// A string that is not valid UTF-8 is refused rather than lossily decoded.
    #[test]
    fn refuses_non_utf8_in_a_string() {
        let doc = [b'"', 0xff, 0xfe, b'"'];
        assert_eq!(parse(&doc), Err(JsonError::Malformed));
    }

    /// Trailing bytes after one value: `expect_end` is the strict-entry-point rule,
    /// and `parse_value` alone does not apply it.
    #[test]
    fn expect_end_refuses_trailing_junk() {
        let mut p = JsonParser::new(b"[1] x");
        assert!(p.parse_value().is_ok());
        assert_eq!(p.expect_end(), Err(JsonError::Malformed));
        let mut p = JsonParser::new(b"[1] \n");
        assert!(p.parse_value().is_ok());
        assert_eq!(p.expect_end(), Ok(()));
    }

    /// The strict reader refuses an out-of-`i64` number ANYWHERE, including under a
    /// key no caller reads: the refusal is a property of the document, not of the
    /// decoder's field list. The forward-compat reader accepts the same token.
    #[test]
    fn the_strict_reader_refuses_numbers_outside_i64_wherever_they_sit() {
        let doc = b"{\"unknown_future_key\":9223372036854775808}";
        assert_eq!(parse(doc), Err(JsonError::Malformed));
        assert!(JsonParser::new_magnitude_numbers(doc).parse_value().is_ok());
        // ... and the magnitude reader still refuses one that does not fit u64.
        assert_eq!(
            JsonParser::new_magnitude_numbers(b"[18446744073709551616]").parse_value(),
            Err(JsonError::Malformed)
        );
    }

    /// A non-array top level is `WrongType` once it parses, and `Malformed` when it
    /// does not — the two facts are distinct, and the vector family pins both.
    #[test]
    fn a_non_array_top_level_is_wrong_type_and_damage_is_malformed() {
        assert_eq!(
            JsonParser::new(b"{}").parse_top_level_array_spanned(),
            Err(JsonError::WrongType)
        );
        assert_eq!(
            JsonParser::new(b"{").parse_top_level_array_spanned(),
            Err(JsonError::Malformed)
        );
    }

    /// `find` reports the FIRST member of a duplicated key, and `None` when absent.
    #[test]
    fn find_takes_the_first_duplicate() {
        let Ok(JsonValue::Object(members)) = parse(br#"{"k":1,"k":2}"#) else {
            panic!("object document must parse");
        };
        let Some(JsonValue::Number(n)) = find(&members, "k") else {
            panic!("k must be a number");
        };
        assert_eq!(n.as_i64(), Some(1));
        assert_eq!(find(&members, "absent"), None);
    }

    // ---- the two production decoders, over one corpus ------------------------

    /// **The extraction's contract, driven through both production entry points.**
    ///
    /// The reader is shared, so a byte string must not be accepted by one family's
    /// decoder and refused by the other's unless a NUMBER MODE explains it. This
    /// walks one corpus through `canonical_decode_saved_view` and
    /// `parse_paired_extensions_array` and asserts they agree on refusal, with the
    /// one documented exception (`paired_at` over `i64::MAX`, accepted only by the
    /// forward-compat reader) asserted separately rather than hidden.
    #[test]
    fn both_production_decoders_refuse_the_same_damage() {
        // Each is a `paired_extensions` array and a `saved_views` array carrying the
        // same damage, so the reader — not the schema — decides.
        let damaged: &[&[u8]] = &[
            b"[",
            b"[{",
            b"[{\"a\"",
            b"[{\"a\":}",
            b"[{\"a\" 1}]",
            b"[{a:1}]",
            b"[1,]",
            b"[{\"a\":1} {\"b\":2}]",
            b"[\"unterminated",
            b"[1.5]",
            b"[1e5]",
            b"[-]",
            b"[tru]",
            b"[{\"a\":\"\\q\"}]",
            b"[{\"a\":[\"\\ud83d\"]}]",
        ];
        for doc in damaged {
            assert_eq!(
                canonical_decode_saved_view(doc),
                Err(SavedViewParseError::Malformed),
                "saved_view {doc:?}"
            );
            assert_eq!(
                parse_paired_extensions_array(doc),
                Err(PairedExtensionParseError::Malformed),
                "paired_extension {doc:?}"
            );
        }
        // The documented mode split, stated as a test: a `u64` magnitude beyond
        // `i64` is damage to the strict reader and a passable value to the
        // forward-compat one.
        let big = br#"[{"extension_id":"x","future":18446744073709551615,"revoked":false,"token_value":"y"}]"#;
        assert!(parse_paired_extensions_array(big).is_ok());
        let big_view = br#"[{"id":"0190","name":"v","view_type":"list","filters":{"kind":"all"},"future":18446744073709551615}]"#;
        assert_eq!(
            canonical_decode_saved_view(big_view),
            Err(SavedViewParseError::Malformed)
        );
    }

    /// **Round trip.** Both production encoders emit documents their own decoder
    /// accepts through this reader and re-emits byte-identically, so the shared
    /// reader is not merely "one parser" but the one the writers were written
    /// against.
    #[test]
    fn both_production_codecs_round_trip_through_the_shared_reader() {
        use crate::paired_extension::canonical_encode_paired_extensions;
        use crate::paired_extension::PairedExtension;

        let records = vec![PairedExtension {
            extension_id: "clipper@myne.md".to_string(),
            token_value: "00ff".to_string(),
            revoked: false,
            paired_at: Some(1_700_000_000),
        }];
        let bytes = canonical_encode_paired_extensions(&records);
        let (decoded, consumed) =
            parse_paired_extensions_array(&bytes).expect("own encoder output parses");
        assert_eq!(consumed, bytes.len());
        assert_eq!(canonical_encode_paired_extensions(&decoded), bytes);

        // The `saved_views` half: an array the strict reader accepts, decoded and
        // re-encoded to the same bytes.
        let view = br#"[{"card_size":2,"columns":["a"],"filters":{"children":[{"kind":"hasTag","tag":"work"}],"kind":"and"},"id":"0190","name":"Work","view_type":"table"}]"#;
        let (decoded, consumed) =
            crate::saved_view::parse_saved_views_array(view).expect("view array parses");
        assert_eq!(consumed, view.len());
        assert_eq!(
            crate::saved_view::canonical_encode_saved_views(&decoded),
            view,
            "the reader and the writer agree byte for byte"
        );
    }
}
