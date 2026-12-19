"""Decode the fixture with libpng's simplified png_image API on Linux."""
import ctypes as c
from ctypes.util import find_library


class Image(c.Structure):
    _fields_ = [('opaque', c.c_void_p), ('version', c.c_uint32), ('width', c.c_uint32),
                ('height', c.c_uint32), ('format', c.c_uint32), ('flags', c.c_uint32),
                ('colormap_entries', c.c_uint32), ('warning_or_error', c.c_uint32),
                ('message', c.c_char * 64)]


def decode_rgb(data):
    lib = c.CDLL(find_library('png16') or 'libpng16.so.16')
    image = Image(version=1)
    try:
        if not lib.png_image_begin_read_from_memory(c.byref(image),data,c.c_size_t(len(data))):
            raise ValueError(image.message)
        assert 0<image.width<=2500 and image.height==240
        image.format = 2  # PNG_FORMAT_RGB
        pixels = c.create_string_buffer(image.width*image.height*3)
        if not lib.png_image_finish_read(c.byref(image),None,pixels,0,None):
            raise ValueError(image.message)
        return image.width,image.height,pixels.raw
    finally:
        lib.png_image_free(c.byref(image))
