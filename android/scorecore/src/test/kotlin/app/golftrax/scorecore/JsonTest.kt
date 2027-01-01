package app.golftrax.scorecore

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull

class JsonTest {
    @Test
    fun readsNumbersAsJavaScriptDoes() {
        assertEquals(5L, safeInteger(Json.parse("5.0")))
        assertEquals(5L, safeInteger(Json.parse("50e-1")))
        assertEquals(9007199254740991, safeInteger(Json.parse("9007199254740991")))
        for (bad in listOf("4.5", "\"5\"", "true", "1e300", "1e400", "9007199254740992", "null")) {
            assertNull(safeInteger(Json.parse(bad)), bad)
        }
    }

    @Test
    fun refusesWhatJsonParseRefuses() {
        val bad = listOf(
            "", " ", "01", "+1", ".5", "1.", "1e", "-", "NaN", "nul", "[1,]", "[1 2]", "{\"a\":1,}", "{a:1}", "{\"a\"}",
            "\"\n\"", "\"\\x\"", "\"\\u12g4\"", "\"", "[", "1 1", "\uFEFF1", "[".repeat(100_000),
        )
        for (text in bad) assertFailsWith<Json.SyntaxError>(text.take(20)) { Json.parse(text) }
    }

    @Test
    fun anyStringSurvivesUtf8AndStaysOnOneLine() {
        val s = "“Links” \u0000\n\r\t\"\\/ 😀 \uD83D \uDE00\uD83D\u2028é"
        val text = Json.write(mapOf(s to s))
        assertEquals(false, '\n' in text)
        assertEquals(mapOf(s to s), Json.parse(String(text.toByteArray(), Charsets.UTF_8)))
    }
}
