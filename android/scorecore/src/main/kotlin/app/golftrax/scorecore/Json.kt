package app.golftrax.scorecore

/**
 * JSON with JavaScript's rules, because the reference implementation is
 * JavaScript: every number is a double, so `5.0` is the integer 5 while `4.5`,
 * `"5"` and `true` are not. Values are Map, List, String, Double, Boolean and null.
 * No dependency, so the same code runs on the watch, the JVM and in tests.
 */
object Json {
    class SyntaxError(message: String) : Exception(message)

    fun parse(text: String): Any? = Parser(text).document()

    fun write(value: Any?): String = StringBuilder().also { write(it, value) }.toString()

    private fun write(out: StringBuilder, value: Any?) {
        when (value) {
            null -> out.append("null")
            is String -> writeString(out, value)
            is Boolean -> out.append(value)
            is Int, is Long -> out.append(value)
            is Double -> when {
                value.isNaN() || value.isInfinite() -> out.append("null")
                value == Math.rint(value) && Math.abs(value) < 1e18 -> out.append(value.toLong())
                else -> out.append(value)
            }
            is Map<*, *> -> {
                out.append('{')
                var first = true
                for ((k, v) in value) {
                    if (!first) out.append(',')
                    first = false
                    writeString(out, k as String)
                    out.append(':')
                    write(out, v)
                }
                out.append('}')
            }
            is List<*> -> {
                out.append('[')
                value.forEachIndexed { i, v ->
                    if (i > 0) out.append(',')
                    write(out, v)
                }
                out.append(']')
            }
            else -> throw IllegalArgumentException("not JSON: ${value::class}")
        }
    }

    private fun writeString(out: StringBuilder, s: String) {
        out.append('"')
        for (i in s.indices) {
            val c = s[i]
            when {
                c == '"' -> out.append("\\\"")
                c == '\\' -> out.append("\\\\")
                c == '\n' -> out.append("\\n")
                c == '\r' -> out.append("\\r")
                c == '\t' -> out.append("\\t")
                // Half a surrogate pair cannot be stored as UTF-8.
                c < ' ' || isLoneSurrogate(s, i) ->
                    out.append("\\u").append(c.code.toString(16).padStart(4, '0'))
                else -> out.append(c)
            }
        }
        out.append('"')
    }

    private fun isLoneSurrogate(s: String, i: Int): Boolean {
        val c = s[i]
        return when {
            c.isHighSurrogate() -> i + 1 >= s.length || !s[i + 1].isLowSurrogate()
            c.isLowSurrogate() -> i == 0 || !s[i - 1].isHighSurrogate()
            else -> false
        }
    }

    private class Parser(private val s: String) {
        private var i = 0
        private var depth = 0

        fun document(): Any? {
            val v = value()
            space()
            if (i != s.length) fail()
            return v
        }

        private fun fail(): Nothing = throw SyntaxError("bad JSON at $i")

        private fun space() {
            while (i < s.length && (s[i] == ' ' || s[i] == '\n' || s[i] == '\r' || s[i] == '\t')) i++
        }

        private fun take(c: Char): Boolean {
            if (i < s.length && s[i] == c) {
                i++
                return true
            }
            return false
        }

        private fun expect(c: Char) {
            if (!take(c)) fail()
        }

        private fun value(): Any? {
            space()
            if (i >= s.length) fail()
            return when (s[i]) {
                '{' -> nested(::obj)
                '[' -> nested(::arr)
                '"' -> string()
                't' -> word("true", true)
                'f' -> word("false", false)
                'n' -> word("null", null)
                else -> number()
            }
        }

        /** Bounded, so hostile input is an error rather than a stack overflow. */
        private fun <T> nested(read: () -> T): T {
            if (++depth > 200) fail()
            i++
            val v = read()
            depth--
            return v
        }

        private fun word(w: String, v: Any?): Any? {
            if (!s.startsWith(w, i)) fail()
            i += w.length
            return v
        }

        private fun obj(): Map<String, Any?> {
            val out = LinkedHashMap<String, Any?>()
            space()
            if (take('}')) return out
            while (true) {
                space()
                if (i >= s.length || s[i] != '"') fail()
                val k = string()
                space()
                expect(':')
                out[k] = value()
                space()
                if (take('}')) return out
                expect(',')
            }
        }

        private fun arr(): List<Any?> {
            val out = ArrayList<Any?>()
            space()
            if (take(']')) return out
            while (true) {
                out.add(value())
                space()
                if (take(']')) return out
                expect(',')
            }
        }

        private fun string(): String {
            expect('"')
            val out = StringBuilder()
            while (true) {
                if (i >= s.length) fail()
                val c = s[i++]
                when {
                    c == '"' -> return out.toString()
                    c < ' ' -> fail()
                    c != '\\' -> out.append(c)
                    else -> {
                        if (i >= s.length) fail()
                        when (val e = s[i++]) {
                            '"', '\\', '/' -> out.append(e)
                            'b' -> out.append('\b')
                            'f' -> out.append('\u000c')
                            'n' -> out.append('\n')
                            'r' -> out.append('\r')
                            't' -> out.append('\t')
                            'u' -> {
                                var code = 0
                                repeat(4) {
                                    val d = if (i < s.length) hexDigit(s[i]) else -1
                                    if (d < 0) fail()
                                    code = code * 16 + d
                                    i++
                                }
                                out.append(code.toChar())
                            }
                            else -> fail()
                        }
                    }
                }
            }
        }

        private fun hexDigit(c: Char): Int = when (c) {
            in '0'..'9' -> c - '0'
            in 'a'..'f' -> c - 'a' + 10
            in 'A'..'F' -> c - 'A' + 10
            else -> -1
        }

        private fun digits() {
            val from = i
            while (i < s.length && s[i] in '0'..'9') i++
            if (i == from) fail()
        }

        private fun number(): Double {
            val from = i
            take('-')
            if (!take('0')) digits()
            if (take('.')) digits()
            if (i < s.length && (s[i] == 'e' || s[i] == 'E')) {
                i++
                if (i < s.length && (s[i] == '+' || s[i] == '-')) i++
                digits()
            }
            return s.substring(from, i).toDouble()
        }
    }
}

private const val MAX_SAFE_INTEGER = 9007199254740991.0

/** JavaScript's `Number.isSafeInteger`, as a Long; null when it is not one. */
internal fun safeInteger(v: Any?): Long? =
    if (v is Double && v == Math.rint(v) && Math.abs(v) <= MAX_SAFE_INTEGER) v.toLong() else null
