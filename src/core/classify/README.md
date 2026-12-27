Classification scans nested base64, hex, UTF-8 percent escapes and backslash hex or Unicode escapes. Each alignment and normalization pass charges its input length against a shared allowance of 64 times the original UTF-16 length. Exhaustion denies and redacts the entire input as `encoded/budget`.

Whitespace-wrapped base64 needs at least 20 compact characters, uniform widths of at least eight except for a shorter tail, and consistent space or line separators. Two full fragments, a line break or final padding distinguish wrapping from prose. Arbitrary splits are outside this detector.
