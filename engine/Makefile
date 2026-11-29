CUB = ../vendor/cubiomes
SRC = mcseed.c $(CUB)/noise.c $(CUB)/biomes.c $(CUB)/layers.c $(CUB)/biomenoise.c \
      $(CUB)/generator.c $(CUB)/finders.c $(CUB)/util.c $(CUB)/quadbase.c

# Windows (MinGW): .exe names, and link statically so no MinGW DLLs are needed.
ifeq ($(OS),Windows_NT)
EXE = .exe
STATIC = -static
endif

all: mcseed$(EXE) mcextras$(EXE)

mcseed$(EXE): $(SRC)
	$(CC) -O3 -fwrapv -DSTRUCT_CONFIG_OVERRIDE=1 -Wall -Wno-unused-function -o $@ $(SRC) $(STATIC) -lm -lpthread

clean:
	rm -f mcseed mcextras mcseed.exe mcextras.exe

XP = ../vendor/xpple-cubiomes
XSRC = mcextras.c $(wildcard $(XP)/*.c) $(wildcard $(XP)/features/*.c) $(shell find $(XP)/loot -name '*.c')

mcextras$(EXE): $(XSRC)
	$(CC) -O2 -fwrapv -w -o $@ $(XSRC) $(STATIC) -lm
