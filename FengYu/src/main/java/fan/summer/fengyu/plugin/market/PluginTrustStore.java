package fan.summer.fengyu.plugin.market;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.json.JsonMapper;
import fan.summer.fengyu.runtime.RuntimePaths;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyFactory;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Ed25519 publisher trust roots and key/package revocations for downloadable plugins. */
@Service
public class PluginTrustStore {
    static final String BUNDLED_RESOURCE = "/plugin/trusted-publishers.json";
    static final String USER_FILE = "trusted-plugin-publishers.json";
    private final ObjectMapper json = JsonMapper.builder().findAndAddModules().build();
    private final Path runtimeRoot;
    private final TrustDocument testDocument;

    public PluginTrustStore() {
        this(RuntimePaths.root(), null);
    }

    /**
     * A trust store bound to an explicit runtime root — the fleet agent (and its tests)
     * pass the operator overlay location directly instead of the process-wide default.
     * Loads the bundled anchors PLUS {@code <runtimeRoot>/trusted-plugin-publishers.json}.
     */
    public PluginTrustStore(Path runtimeRoot) {
        this(runtimeRoot, null);
    }

    PluginTrustStore(TrustDocument document) {
        this(null, document);
    }

    private PluginTrustStore(Path runtimeRoot, TrustDocument testDocument) {
        this.runtimeRoot = runtimeRoot == null ? null : runtimeRoot.toAbsolutePath().normalize();
        this.testDocument = testDocument;
    }

    public Verification verify(Path archive, String digest, PluginManifest manifest,
            String signatureBase64, String keyId) {
        TrustDocument trust = load();
        for (RevokedPackage revoked : safe(trust.revokedPackages())) {
            boolean id = revoked.id() == null || revoked.id().equals(manifest.id());
            boolean version = revoked.version() == null || revoked.version().equals(manifest.version());
            boolean sha = revoked.sha256() == null || revoked.sha256().equalsIgnoreCase(digest);
            if (id && version && sha) {
                throw new IllegalArgumentException("Plugin package is revoked: " + manifest.id()
                    + " " + manifest.version());
            }
        }
        boolean hasSignature = signatureBase64 != null && !signatureBase64.isBlank();
        boolean hasKey = keyId != null && !keyId.isBlank();
        if (!hasSignature && !hasKey) return new Verification(false, null);
        if (hasSignature != hasKey) {
            throw new IllegalArgumentException("Plugin signature and keyId must be supplied together");
        }
        return verifySignedBytes(archive, digest, manifest.id(), trust, signatureBase64, keyId);
    }

    /**
     * Verifies an Ed25519 publisher signature over the EXACT bytes of an arbitrary file
     * against a namespace token — the fleet app-update path (fleet-protocol.md §5.1/§5.4).
     * Unlike {@link #verify} there is no plugin manifest: {@code namespace} is the subject
     * being authorized — a plugin id (checked with the same dot-boundary prefix rule) or
     * the special entry {@code "app"} that authorizes application update packages. The
     * signature must be present; an absent one is a refusal, not an "unverified ok".
     *
     * @throws IllegalArgumentException on a revoked/malformed digest, revoked or unknown
     *         key, unauthorized namespace, or a signature that does not verify
     */
    public Verification verifyBytes(Path data, String digestHex, String namespace,
            String signatureBase64, String keyId) {
        if (digestHex == null || !digestHex.matches("[0-9a-fA-F]{64}")) {
            throw new IllegalArgumentException("A hex SHA-256 digest is required");
        }
        if (namespace == null || namespace.isBlank()) {
            throw new IllegalArgumentException("A verification namespace is required");
        }
        if (signatureBase64 == null || signatureBase64.isBlank()
                || keyId == null || keyId.isBlank()) {
            throw new IllegalArgumentException("Signature and keyId must be supplied together");
        }
        TrustDocument trust = load();
        for (RevokedPackage revoked : safe(trust.revokedPackages())) {
            boolean sha = revoked.sha256() == null || revoked.sha256().equalsIgnoreCase(digestHex);
            boolean id = revoked.id() == null || revoked.id().equals(namespace);
            if (sha && id) {
                throw new IllegalArgumentException("Package is revoked: " + namespace);
            }
        }
        return verifySignedBytes(data, digestHex, namespace, trust, signatureBase64, keyId);
    }

    /** Shared trust-core: revoked-key check, key lookup, namespace rule, Ed25519 verify. */
    private Verification verifySignedBytes(Path data, String digest, String namespace,
            TrustDocument trust, String signatureBase64, String keyId) {
        if (safe(trust.revokedKeys()).contains(keyId)) {
            throw new IllegalArgumentException("Plugin publisher key is revoked: " + keyId);
        }
        PublisherKey publisher = safe(trust.keys()).stream()
            .filter(key -> keyId.equals(key.id())).findFirst()
            .orElseThrow(() -> new IllegalArgumentException("Plugin publisher key is not trusted: " + keyId));
        // Dot boundary: a key authorized for `a.b` must not sign `a.bevil` — prefix matching
        // without the boundary lets one namespace shadow a sibling namespace (C3). A trailing
        // dot in the stored prefix (e.g. "com.acme.") is accepted as the same boundary. The
        // special namespace token "app" matches only an exact stored "app" entry.
        boolean namespaceAllowed = safe(publisher.namespaces()).stream()
            .map(prefix -> prefix != null && prefix.endsWith(".")
                ? prefix.substring(0, prefix.length() - 1) : prefix)
            .anyMatch(prefix -> namespace.equals(prefix)
                || (prefix != null && !prefix.isBlank() && namespace.startsWith(prefix + ".")));
        if (!namespaceAllowed) {
            throw new IllegalArgumentException("Publisher key " + keyId
                + " is not authorized for " + namespace);
        }
        try {
            byte[] publicKey = Base64.getDecoder().decode(stripPem(publisher.publicKey()));
            byte[] signatureBytes = Base64.getDecoder().decode(signatureBase64.trim());
            Signature verifier = Signature.getInstance("Ed25519");
            verifier.initVerify(KeyFactory.getInstance("Ed25519")
                .generatePublic(new X509EncodedKeySpec(publicKey)));
            try (InputStream input = Files.newInputStream(data)) {
                byte[] buffer = new byte[64 * 1024];
                for (int count; (count = input.read(buffer)) >= 0;) verifier.update(buffer, 0, count);
            }
            if (!verifier.verify(signatureBytes)) {
                throw new IllegalArgumentException("Plugin signature is invalid for key " + keyId);
            }
            return new Verification(true, keyId);
        } catch (IllegalArgumentException e) {
            throw e;
        } catch (Exception e) {
            throw new IllegalArgumentException("Cannot verify plugin signature: " + e.getMessage(), e);
        }
    }

    private TrustDocument load() {
        if (testDocument != null) return testDocument;
        List<TrustDocument> documents = new ArrayList<>();
        try (InputStream bundled = PluginTrustStore.class.getResourceAsStream(BUNDLED_RESOURCE)) {
            if (bundled != null) documents.add(json.readValue(bundled, TrustDocument.class));
        } catch (IOException e) {
            throw new IllegalStateException("Cannot read bundled plugin trust store", e);
        }
        Path user = runtimeRoot == null ? null : runtimeRoot.resolve(USER_FILE);
        if (user != null && Files.isRegularFile(user)) {
            try { documents.add(json.readValue(user.toFile(), TrustDocument.class)); }
            catch (IOException e) { throw new IllegalStateException("Cannot read " + user, e); }
        }
        Map<String, PublisherKey> keys = new LinkedHashMap<>();
        List<String> revokedKeys = new ArrayList<>();
        List<RevokedPackage> revokedPackages = new ArrayList<>();
        for (TrustDocument document : documents) {
            for (PublisherKey key : safe(document.keys())) {
                PublisherKey previous = keys.putIfAbsent(key.id(), key);
                if (previous != null && !previous.equals(key)) {
                    throw new IllegalStateException("Conflicting plugin trust key id: " + key.id());
                }
            }
            revokedKeys.addAll(safe(document.revokedKeys()));
            revokedPackages.addAll(safe(document.revokedPackages()));
        }
        return new TrustDocument(List.copyOf(keys.values()), List.copyOf(revokedKeys),
            List.copyOf(revokedPackages));
    }

    private static String stripPem(String value) {
        if (value == null) throw new IllegalArgumentException("Trusted publisher publicKey is required");
        return value.replaceAll("-----(BEGIN|END) PUBLIC KEY-----", "").replaceAll("\\s", "");
    }

    private static <T> List<T> safe(List<T> values) { return values == null ? List.of() : values; }

    public record PublisherKey(String id, String publicKey, List<String> namespaces) {}
    public record RevokedPackage(String id, String version, String sha256) {}
    /**
     * Tolerates unknown keys so the bundled/user JSON files can carry documentation fields
     * (e.g. a leading {@code _comment} header explaining how to inject production keys)
     * without breaking signature verification boot-up.
     */
    @com.fasterxml.jackson.annotation.JsonIgnoreProperties(ignoreUnknown = true)
    public record TrustDocument(List<PublisherKey> keys, List<String> revokedKeys,
                                List<RevokedPackage> revokedPackages) {}
    public record Verification(boolean trusted, String keyId) {}
}
