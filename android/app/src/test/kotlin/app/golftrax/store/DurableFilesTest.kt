package app.golftrax.store

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class DurableFilesTest {
    @get:Rule
    val temp = TemporaryFolder()

    private val dir get() = File(temp.root, "vault")

    @Test
    fun `keeps the latest text for each id, across restarts`() {
        DurableFiles(dir).put("a", "one")
        DurableFiles(dir).put("b", "two")
        DurableFiles(dir).put("a", "three")
        assertEquals(listOf(StoredText("a", "three"), StoredText("b", "two")), DurableFiles(dir).all())
    }

    @Test
    fun `ids may hold anything, and cannot leave the folder`() {
        val ids = listOf("", "../../etc/passwd", "a\nb", "ünï/😀", "x".repeat(5000))
        val files = DurableFiles(dir)
        for (id in ids) files.put(id, "text of $id\n")
        assertEquals(ids.sorted().map { StoredText(it, "text of $it\n") }, files.all())
        assertEquals(listOf(dir), temp.root.listFiles()!!.toList())
        for (id in ids) files.remove(id)
        assertEquals(0, dir.listFiles()!!.size)
    }

    @Test
    fun `a write cut short leaves the old text`() {
        val files = DurableFiles(dir)
        files.put("a", "old")
        File(dir, dir.listFiles()!!.single().name + ".tmp").writeText("1\nanew but tor")
        assertEquals(listOf(StoredText("a", "old")), DurableFiles(dir).all())
        files.put("a", "new")
        assertEquals(listOf(StoredText("a", "new")), files.all())
    }

    @Test
    fun `a damaged file is reported and hides nothing else`() {
        val files = DurableFiles(dir)
        files.put("a", "fine")
        for ((i, junk) in listOf("", "\n", "999\nabc", "-1\nabc", "no length").withIndex()) {
            File(dir, "junk$i.txt").writeText(junk)
        }
        val bad = mutableListOf<String>()
        assertEquals(listOf(StoredText("a", "fine")), files.all { bad += it.name })
        assertEquals(5, bad.size)
    }

    @Test
    fun `removing what is not there is fine`() {
        DurableFiles(dir).remove("a")
        assertEquals(emptyList<StoredText>(), DurableFiles(dir).all())
        assertFalse(dir.exists())
    }
}
