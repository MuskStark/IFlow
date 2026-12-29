package fan.summer.fengyu.license;

import fan.summer.fengyu.ExitCodes;
import org.springframework.beans.factory.support.BeanDefinitionRegistry;
import org.springframework.beans.factory.support.BeanDefinitionRegistryPostProcessor;
import org.springframework.beans.factory.support.GenericBeanDefinition;
import org.springframework.stereotype.Component;

import java.io.InputStream;
import java.lang.management.ManagementFactory;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.CodeSigner;
import java.security.MessageDigest;
import java.security.cert.Certificate;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.jar.JarEntry;
import java.util.jar.JarFile;

/**
 * The PLAIN bootstrapper for the sealed license package — the only non-vaulted class
 * besides the generated {@link LicenseSeal}. When the build is sealed
 * ({@code LicenseSeal.SEAL_ENABLED}, i.e. guard enabled + signing configured), the
 * post-shade {@code LicenseProtector} has encrypted every other class of this package
 * into {@code META-INF/fengyu/license.bin} and removed their plain entries; this class:
 *
 * <ol>
 *   <li>verifies the running jar's integrity — a signature file must exist, this class's
 *       entry must carry code signers whose certificate fingerprint matches the baked
 *       {@link LicenseSeal#SIGNER_FP}, the vault blob must exist and be signed; the JVM
 *       itself refuses tampered signed entries at load/read time;</li>
 *   <li>halts on debugger/agent injection ({@code -javaagent}, {@code -Xdebug}, jdwp…)
 *       — these flags have no legitimate use in shipped builds;</li>
 *   <li>decrypts the vault blob and registers {@code LicenseGuard} as a Spring bean
 *       through a dedicated class loader, so the recurring guard runs exactly as it does
 *       in unsealed builds while its bytecode stays invisible to static analysis.</li>
 * </ol>
 *
 * <p>Any failure on this path terminates the process silently via
 * {@link Runtime#halt(int)} with {@link ExitCodes#LICENSE_TERMINATED} — no log, no
 * message — matching the guard's no-report contract. When the build is NOT sealed
 * ({@code SEAL_ENABLED == false}, e.g. CI or placeholder builds) this class does
 * nothing: the plain license classes are on the classpath and component-scanned as
 * usual. Running an ENABLED build from a directory (IDE) skips the jar checks and
 * registers the plain class — dev runs are not protected builds.
 *
 * <p>Known ceiling (documented, not hidden): a determined attacker with full control of
 * the machine can patch this class AND strip the signature — every layer here raises the
 * effort, none is an absolute guarantee.
 */
@Component
public class Bootstrap implements BeanDefinitionRegistryPostProcessor {

    private static final String GUARD_CLASS = "fan.summer.fengyu.license.LicenseGuard";
    private static final String SELF_CLASS_RESOURCE = "fan/summer/fengyu/license/Bootstrap.class";
    /**
     * Vault-side adapter behind the PLAIN fleet interface
     * {@code fan.summer.fengyu.fleet.FleetBakedIdentityProvider}: plain code must never
     * name a license class (a constructor signature is enough to fail linking), so the
     * fleet agent consumes the baked constants through this registered bridge instead.
     */
    private static final String FLEET_BRIDGE_CLASS = "fan.summer.fengyu.license.FleetAccessBridge";
    private static final String SELF_FLEET_BRIDGE_RESOURCE = "fan/summer/fengyu/license/FleetAccessBridge.class";

    /** Bean name — must match Spring's default naming for the scanned component case. */
    private static final String GUARD_BEAN = "licenseGuard";
    /** Bean name — must match Spring's default naming for {@link #FLEET_BRIDGE_CLASS}. */
    private static final String FLEET_BRIDGE_BEAN = "fleetAccessBridge";

    @Override
    public void postProcessBeanDefinitionRegistry(BeanDefinitionRegistry registry) {
        try {
            if (!LicenseSeal.SEAL_ENABLED) {
                // Plain build (CI, placeholder, IDE): the component scan registers
                // LicenseGuard from the classpath — nothing to do here.
                return;
            }
            Path artifact = artifactPath();
            if (artifact != null && Files.isRegularFile(artifact)) {
                if (registry.containsBeanDefinition(GUARD_BEAN)
                        || registry.containsBeanDefinition(FLEET_BRIDGE_BEAN)) {
                    // The scan found plain license classes despite a sealed jar — the
                    // package leaked outside the vault. Refuse to run.
                    halt();
                    return;
                }
                runSealed(registry, artifact);
                return;
            }
            // Directory run (IDE) with an ENABLED build: plain classes on the classpath.
            if (!registry.containsBeanDefinition(GUARD_BEAN)) {
                GenericBeanDefinition definition = new GenericBeanDefinition();
                definition.setBeanClassName(GUARD_CLASS);
                registry.registerBeanDefinition(GUARD_BEAN, definition);
            }
            if (!registry.containsBeanDefinition(FLEET_BRIDGE_BEAN)) {
                GenericBeanDefinition definition = new GenericBeanDefinition();
                definition.setBeanClassName(FLEET_BRIDGE_CLASS);
                registry.registerBeanDefinition(FLEET_BRIDGE_BEAN, definition);
            }
        } catch (Throwable t) {
            halt();
        }
    }

    private void runSealed(BeanDefinitionRegistry registry, Path artifact) throws Exception {
        if (debuggerDetected(ManagementFactory.getRuntimeMXBean().getInputArguments())) {
            halt();
            return;
        }
        try (JarFile jar = new JarFile(artifact.toFile(), true)) {
            if (!hasSignatureFile(jar)) {
                halt();
                return;
            }
            JarEntry self = jar.getJarEntry(SELF_CLASS_RESOURCE);
            if (self == null || !signedBySealedKey(jar, self)) {
                halt();
                return;
            }
            JarEntry blob = jar.getJarEntry(LicenseSeal.BLOB_RESOURCE);
            if (blob == null || !signedBySealedKey(jar, blob)) {
                halt();
                return;
            }
            if (jar.getJarEntry(GUARD_CLASS.replace('.', '/') + ".class") != null
                    || jar.getJarEntry(SELF_FLEET_BRIDGE_RESOURCE) != null) {
                // A sealed jar must not also ship plain vault classes.
                halt();
                return;
            }
            byte[] sealed;
            try (InputStream in = jar.getInputStream(blob)) {
                // Reading a tampered signed entry throws SecurityException — caught below.
                sealed = in.readAllBytes();
            }
            Map<String, byte[]> classes = LicenseSeal.decryptBlob(sealed, LicenseSeal.blobKey());
            VaultClassLoader vault = new VaultClassLoader(Bootstrap.class.getClassLoader(), classes);
            Class<?> guard = vault.loadClass(GUARD_CLASS);
            GenericBeanDefinition definition = new GenericBeanDefinition();
            definition.setBeanClass(guard);
            definition.setInstanceSupplier(() -> instantiate(guard));
            registry.registerBeanDefinition(GUARD_BEAN, definition);
            registerVaultBean(vault, FLEET_BRIDGE_CLASS, FLEET_BRIDGE_BEAN, registry);
        }
    }

    private Object instantiate(Class<?> guard) {
        try {
            return guard.getDeclaredConstructor().newInstance();
        } catch (Throwable t) {
            halt();
            throw new IllegalStateException(t);
        }
    }

    /** Registers one vault class as a bean created through the vault loader. */
    private void registerVaultBean(VaultClassLoader vault, String className, String beanName,
            BeanDefinitionRegistry registry) throws Exception {
        Class<?> beanClass = vault.loadClass(className);
        GenericBeanDefinition definition = new GenericBeanDefinition();
        definition.setBeanClass(beanClass);
        definition.setInstanceSupplier(() -> instantiate(beanClass));
        registry.registerBeanDefinition(beanName, definition);
    }

    private static boolean hasSignatureFile(JarFile jar) {
        var entries = jar.entries();
        while (entries.hasMoreElements()) {
            String name = entries.nextElement().getName();
            if (name.startsWith("META-INF/") && name.endsWith(".SF")) {
                return true;
            }
        }
        return false;
    }

    /**
     * True when the entry is signed and the signer certificate's SHA-256 matches the
     * baked {@link LicenseSeal#SIGNER_FP} — i.e. the artifact was signed by the same
     * keystore the build was configured with, not re-signed by someone else.
     */
    private static boolean signedBySealedKey(JarFile jar, JarEntry entry) throws Exception {
        try (InputStream in = jar.getInputStream(entry)) {
            in.readAllBytes(); // triggers the JVM's per-entry signature verification
        }
        CodeSigner[] signers = entry.getCodeSigners();
        if (signers == null || signers.length == 0 || LicenseSeal.SIGNER_FP.isBlank()) {
            return false;
        }
        Certificate leaf = signers[0].getSignerCertPath().getCertificates().get(0);
        String fingerprint = HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(leaf.getEncoded()));
        return fingerprint.equalsIgnoreCase(LicenseSeal.SIGNER_FP);
    }

    /** Package-private for tests: agent/debugger flags have no legitimate use in shipped builds. */
    static boolean debuggerDetected(List<String> arguments) {
        for (String argument : arguments) {
            String lowered = argument.toLowerCase(Locale.ROOT);
            if (lowered.startsWith("-javaagent")
                    || lowered.startsWith("-agentlib")
                    || lowered.startsWith("-agentpath")
                    || lowered.contains("jdwp")
                    || lowered.equals("-xdebug")) {
                return true;
            }
        }
        return false;
    }

    private static Path artifactPath() throws Exception {
        var source = Bootstrap.class.getProtectionDomain().getCodeSource();
        if (source == null || source.getLocation() == null) {
            return null;
        }
        return Path.of(source.getLocation().toURI());
    }

    private static void halt() {
        Runtime.getRuntime().halt(ExitCodes.LICENSE_TERMINATED);
    }

    /** Class loader over the decrypted vault classes; parent-first for everything else. */
    private static final class VaultClassLoader extends ClassLoader {

        private final Map<String, byte[]> classes;

        VaultClassLoader(ClassLoader parent, Map<String, byte[]> classes) {
            super("fengyu-license-vault", parent);
            this.classes = classes;
        }

        @Override
        protected Class<?> findClass(String name) throws ClassNotFoundException {
            byte[] bytecode = classes.get(name);
            if (bytecode == null) {
                throw new ClassNotFoundException(name);
            }
            return defineClass(name, bytecode, 0, bytecode.length);
        }
    }

    /** Unused hook — registry post-processing is all this bean does. */
    @Override
    public void postProcessBeanFactory(org.springframework.beans.factory.config.ConfigurableListableBeanFactory beanFactory) {
        // no-op
    }
}
