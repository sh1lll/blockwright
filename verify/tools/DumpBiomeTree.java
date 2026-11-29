// Dumps the overworld biome search tree (Climate.RTree) that the game builds from
// OverworldBiomeBuilder, as JSON on stdout. Run against an unobfuscated server jar
// (26.1+) on the classpath. Used to generate cubiomes biome tables for new versions.
//
// Node JSON: {"p":[[min,max] x7], "c":[children]}  or leaf {"p":[...], "b":"minecraft:plains"}

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.List;
import java.util.function.Consumer;

public class DumpBiomeTree {
    static Object field(Object o, String... names) throws Exception {
        for (Class<?> c = o.getClass(); c != null; c = c.getSuperclass()) {
            for (String n : names) {
                try {
                    Field f = c.getDeclaredField(n);
                    f.setAccessible(true);
                    return f.get(o);
                } catch (NoSuchFieldException ignored) { }
            }
        }
        StringBuilder have = new StringBuilder();
        for (Class<?> c = o.getClass(); c != null; c = c.getSuperclass())
            for (Field f : c.getDeclaredFields()) have.append(c.getSimpleName()).append('.').append(f.getName()).append(' ');
        throw new NoSuchFieldException(String.join("/", names) + " in " + o.getClass() + " (fields: " + have + ")");
    }

    static long longOf(Object param, String name) throws Exception {
        try {
            Method m = param.getClass().getDeclaredMethod(name);
            m.setAccessible(true);
            return (long) m.invoke(param);
        } catch (NoSuchMethodException e) {
            return (long) field(param, name);
        }
    }

    static void node(Object n, StringBuilder out) throws Exception {
        Object[] space = (Object[]) field(n, "parameterSpace");
        out.append("{\"p\":[");
        for (int i = 0; i < space.length; i++) {
            if (i > 0) out.append(',');
            out.append('[').append(longOf(space[i], "min")).append(',').append(longOf(space[i], "max")).append(']');
        }
        out.append(']');
        String cls = n.getClass().getSimpleName();
        if (cls.contains("Leaf")) {
            Object value = field(n, "value");
            Object id = null;
            for (String name : new String[] { "identifier", "location" }) {
                try { id = value.getClass().getMethod(name).invoke(value); break; } catch (NoSuchMethodException ignored) { }
            }
            out.append(",\"b\":\"").append(id).append('"');
        } else {
            Object[] children = (Object[]) field(n, "children");
            out.append(",\"c\":[");
            for (int i = 0; i < children.length; i++) {
                if (i > 0) out.append(',');
                node(children[i], out);
            }
            out.append(']');
        }
        out.append('}');
    }

    public static void main(String[] args) throws Exception {
        try {
            Class.forName("net.minecraft.SharedConstants").getMethod("tryDetectVersion").invoke(null);
            Class.forName("net.minecraft.server.Bootstrap").getMethod("bootStrap").invoke(null);
        } catch (Throwable t) {
            System.err.println("bootstrap skipped: " + t);
        }
        Class<?> builderClass = Class.forName("net.minecraft.world.level.biome.OverworldBiomeBuilder");
        Object builder = builderClass.getDeclaredConstructor().newInstance();
        List<Object> points = new ArrayList<>();
        Method add = null;
        for (Method m : builderClass.getDeclaredMethods())
            if (m.getName().equals("addBiomes") && m.getParameterCount() == 1) add = m;
        add.setAccessible(true);
        add.invoke(builder, (Consumer<Object>) points::add);

        Class<?> listClass = Class.forName("net.minecraft.world.level.biome.Climate$ParameterList");
        Object list = listClass.getConstructor(List.class).newInstance(points);
        Object index = field(list, "index");
        Object root = field(index, "root");
        StringBuilder out = new StringBuilder();
        out.append("{\"points\":").append(points.size()).append(",\"root\":");
        node(root, out);
        out.append('}');
        // The game's bootstrap redirects System.out into its logger, so write a file.
        java.nio.file.Files.writeString(java.nio.file.Path.of(args[0]), out);
    }
}
