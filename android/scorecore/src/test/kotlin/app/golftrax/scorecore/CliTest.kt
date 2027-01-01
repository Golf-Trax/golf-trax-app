package app.golftrax.scorecore

import java.nio.file.Files
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class CliTest {
    @Test
    fun answersInTheAgreedShapes() {
        val dir = Files.createTempDirectory("cli").toFile()
        WatchStore(dir).use { s ->
            fun ask(line: String) = Json.write(run(s, line))
            val seed = """{"id":"r1","courseId":"c","courseName":"C","clubName":"C","gender":"male","teeName":"T",""" +
                """"roundLength":"front9","date":"d","holes":[{"holeNumber":7,"par":4,"handicap":1,"yardage":410}]}"""
            val other = """{"id":"00000000000000aa","round":"r1","hole":7,"field":"score","value":4,"t":1,"device":"p-00000001","over":[]}"""
            fun phone(ops: String) = Json.write(
                mapOf("cmd" to "receive", "message" to """{"v":1,"kind":"phone","device":"p-00000001","rounds":[{"seed":$seed,"ops":[$ops]}]}"""),
            )
            assertEquals("""{"ok":true}""", ask(phone("")))
            assertEquals("""{"ok":true}""", ask("""{"cmd":"enter","round":"r1","hole":7,"score":5,"putts":2,"fairway":1,"now":10}"""))
            assertEquals("""{"ok":true}""", ask("""{"cmd":"enter","round":"r1","hole":7,"fairway":null,"now":11}"""))
            assertEquals("""{"ok":true}""", ask(phone(other)))
            assertEquals("""{"ok":true}""", ask("""{"cmd":"finish","round":"r1","now":12}"""))
            assertEquals(
                """{"holes":[{"holeNumber":7,"score":5,"putts":2,"fairway":null}],"done":true,""" +
                    """"conflicts":[{"hole":7,"field":"score","values":[5,4]}]}""",
                ask("""{"cmd":"card","round":"r1"}"""),
            )
            val message = parseMessage(run(s, """{"cmd":"publish"}""")["message"] as String) as WatchMessage
            assertEquals(s.device, message.device)
            assertEquals(6, message.rounds.single().ops.size)
            for (bad in listOf("""{"cmd":"enter","round":"r1","hole":7,"score":4.5}""", """{"cmd":"card","round":"x"}""", "{}", "3")) {
                assertFailsWith<IllegalArgumentException>(bad) { run(s, bad) }
            }
        }
        dir.deleteRecursively()
    }

    @Test
    fun tellsItsStateAndUsesGivenIds() {
        val dir = Files.createTempDirectory("cli").toFile()
        WatchStore(dir, newDevice = "w-00c0ffee").use { s ->
            fun ask(line: String) = Json.write(run(s, line))
            val seed = """{"id":"r1","courseId":"c","courseName":"C","clubName":"C","gender":"male","teeName":"T",""" +
                """"roundLength":"front9","date":"d","holes":[{"holeNumber":7,"par":4,"handicap":1,"yardage":410}]}"""
            val phone = Json.write(
                mapOf("cmd" to "receive", "message" to """{"v":1,"kind":"phone","device":"p-00000001","active":"r1","rounds":[{"seed":$seed,"ops":[]}]}"""),
            )
            val state = """{"cmd":"state"}"""
            assertEquals("""{"device":"w-00c0ffee","active":null,"lacking":null,"onPhone":[]}""", ask(state))
            ask(phone)
            assertEquals("""{"device":"w-00c0ffee","active":"r1","lacking":[],"onPhone":[]}""", ask(state))
            fun finish(ids: String) = """{"cmd":"finish","round":"r1","now":9,"ids":$ids}"""
            val id = "00000000000000aa"
            for (bad in listOf("null", "[]", """["AA"]""", """["$id","$id"]""")) {
                assertFailsWith<IllegalArgumentException>(bad) { run(s, finish(bad)) }
            }
            ask(finish("""["$id"]"""))
            assertFailsWith<IllegalArgumentException>("used already") { run(s, finish("""["$id"]""")) }
            ask(phone)
            assertEquals("""{"device":"w-00c0ffee","active":"r1","lacking":["$id"],"onPhone":[]}""", ask(state))
        }
        dir.deleteRecursively()
    }
}
