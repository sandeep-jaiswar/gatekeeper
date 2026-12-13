package io.gatekeeper.gradle;

import org.gradle.api.DefaultTask;
import org.gradle.api.file.ConfigurableFileCollection;
import org.gradle.api.file.DirectoryProperty;
import org.gradle.api.tasks.InputFiles;
import org.gradle.api.tasks.OutputDirectory;
import org.gradle.api.tasks.PathSensitive;
import org.gradle.api.tasks.PathSensitivity;
import org.gradle.api.tasks.TaskAction;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HexFormat;
import java.util.List;

/**
 * Writes {@code SHA256SUMS} (sha256sum format, {@code <hex>  <file>}) for the bundled natives, so the loader can key and
 * verify its cache without hashing the libraries at every start. The manifest is bundled beside the natives.
 */
public abstract class NativeDigestsTask extends DefaultTask {
    static final String MANIFEST = "SHA256SUMS";

    @InputFiles
    @PathSensitive(PathSensitivity.NAME_ONLY)
    public abstract ConfigurableFileCollection getNatives();

    @OutputDirectory
    public abstract DirectoryProperty getOutputDir();

    @TaskAction
    public void write() throws IOException {
        List<File> files = new ArrayList<>(getNatives().getFiles());
        files.sort(Comparator.comparing(File::getName));
        StringBuilder manifest = new StringBuilder();
        for (File f : files) {
            manifest.append(sha256(f.toPath())).append("  ").append(f.getName()).append('\n');
        }
        Path dir = getOutputDir().get().getAsFile().toPath();
        Files.createDirectories(dir);
        Files.writeString(dir.resolve(MANIFEST), manifest.toString(), StandardCharsets.UTF_8);
    }

    private static String sha256(Path file) throws IOException {
        try (InputStream in = Files.newInputStream(file)) {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] buf = new byte[1 << 16];
            for (int r; (r = in.read(buf)) >= 0; ) md.update(buf, 0, r);
            return HexFormat.of().formatHex(md.digest());
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 is not available", e);
        }
    }
}
