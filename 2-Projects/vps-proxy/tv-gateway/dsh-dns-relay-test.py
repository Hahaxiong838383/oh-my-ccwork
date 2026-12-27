#!/usr/bin/env python3
"""Offline tests for scope, DNS responses, upstream selection and both wire protocols."""
import asyncio
import json
from pathlib import Path
import runpy
import socket
import ssl
import struct
import tempfile
from unittest.mock import AsyncMock, patch

mod = runpy.run_path(str(Path(__file__).with_name("dsh-dns-relay.py")))["serve"].__globals__


def query(name, qtype=1, qclass=1):
    labels = [part.encode() for part in name.split(".")]
    return (struct.pack("!6H", 149, 0x0100, 1, 0, 0, 0) +
            b"".join(bytes([len(label)])+label for label in labels) + struct.pack("!BHH", 0, qtype, qclass))


def answer(q, code=0, count=1):
    rr = bytes.fromhex("c00c000100010000003c000401020304")
    return q[:2] + struct.pack("!5H", 0x8180 | code, 1, count, 0, 0) + q[12:] + rr*count


class LocalUDP(asyncio.DatagramProtocol):
    def connection_made(self, transport):
        self.transport = transport

    def datagram_received(self, data, peer):
        self.transport.sendto(answer(data), peer)


async def local_tcp(reader, writer):
    try:
        writer.write(mod["frame"](answer(await mod["read_frame"](reader))))
        await writer.drain()
    finally:
        writer.close()


async def test():
    q = query("WWW.YoUtUbE.CoM")
    resolver_class = mod["Resolver"]
    with tempfile.TemporaryDirectory() as tmp:
        mapping = Path(tmp)/"map.json"
        mapping.write_text(json.dumps(["irrelevant", "hk-hy2", "tv-hy2", "zgo-hy2", "rack-jp-hy2"]))
        resolver = resolver_class("127.0.0.1", 53, mapping)
        assert resolver.tls.check_hostname and resolver.tls.verify_mode == ssl.CERT_REQUIRED
        # Healthy primary returns its exact DNS response for all types, including legitimate negatives.
        for code, count in ((0, 1), (3, 0), (5, 0)):
            expected = answer(q, code, count)
            fallback = AsyncMock()
            with patch.dict(mod, primary=AsyncMock(return_value=expected), dot=fallback):
                assert await resolver.resolve(q) == expected
                fallback.assert_not_awaited()

        # Media suffixes and the two exact update hosts have distinct scopes; neither includes AAAA.
        for packet in (query("myyoutube.com"), query("youtube.com.example"), query("example.org"),
                       query("sub.github.com"), query("other.githubusercontent.com"),
                       query("release-assets.githubusercontent.com.invalid"), query("github.com", 28),
                       query("notggpht.com"), query("ggpht.com.example"), query("maps.googleapis.com"),
                       query("i.ytimg.com", 28), query("i.ytimg.com", 65), query("i.ytimg.com", 1, 3)):
            fallback = AsyncMock()
            split = AsyncMock(side_effect=TimeoutError())
            with patch.dict(mod, primary=split, dot=fallback):
                assert await resolver.resolve(packet) == answer(packet, 2, 0)
                assert [call.args[-1] for call in split.await_args_list] == [False, True]
            fallback.assert_not_awaited()

        for packet in (query("igmp.vip"), query("www.cctv.com"), query("www.youtube.com", 28)):
            fallback = AsyncMock()
            for first in (TimeoutError(), answer(packet, 2, 0), answer(query("wrong.test"))):
                split = AsyncMock(side_effect=[first, answer(packet, 0, 0)])
                with patch.dict(mod, primary=split, dot=fallback):
                    assert await resolver.resolve(packet) == answer(packet, 0, 0)
                    assert split.await_args_list[1].args == ("127.0.0.1", 53, packet, True)
                    fallback.assert_not_awaited()
            with patch.dict(mod, primary=AsyncMock(side_effect=[TimeoutError(), answer(packet, 0, 40)])):
                assert (await resolver.resolve(packet))[2] & 2
        async def stalled(*_):
            await asyncio.sleep(20)
        with patch.dict(mod, primary=stalled, CLIENT_BUDGET=0.05):
            for packet in [q, query("igmp.vip")]:
                assert await asyncio.wait_for(resolver.resolve(packet), 0.3) == answer(packet, 2, 0)
        assert 2 * mod["SPLIT_BUDGET"] < mod["CLIENT_BUDGET"] < 5
        assert resolver.counts["deadline_or_io"] == 2

        for host in ("GitHub.COM", "release-assets.githubusercontent.com", "yt4.ggpht.com",
                     "youtubei.googleapis.com", "www.youtube.com", "accounts.google.com",
                     "oauth2.googleapis.com", "www.gstatic.com", "www.googleapis.com"):
            update = query(host)
            positive = answer(update)
            empty = answer(update, count=0)
            cname_only = positive[:-16] + bytes.fromhex("c00c000500010000003c0003016100")
            for tcp in (False, True):
                for first in (empty, cname_only, answer(update, 2, 0), TimeoutError()):
                    primary_mock = (AsyncMock(side_effect=first) if isinstance(first, Exception)
                                    else AsyncMock(return_value=first))
                    fallback = AsyncMock(side_effect=[empty, positive])
                    with patch.dict(mod, primary=primary_mock, dot=fallback):
                        assert await resolver.resolve(update, tcp=tcp) == positive
                        assert [call.args[0] for call in fallback.await_args_list] == [19203, 19202]
                for preserved in (positive, answer(update, 3, 0), empty[:2] + b"\x83" + empty[3:]):
                    fallback = AsyncMock()
                    with patch.dict(mod, primary=AsyncMock(return_value=preserved), dot=fallback):
                        assert await resolver.resolve(update, tcp=tcp) == preserved
                        fallback.assert_not_awaited()
            with patch.dict(mod, primary=AsyncMock(return_value=empty), dot=AsyncMock(side_effect=OSError())):
                assert await resolver.resolve(update) == empty

        for bad in (answer(q, 2, 0), b"\x00\x01"+answer(q)[2:], answer(query("different.test")), q,
                    b"\x00\x95\x81\x80\x00\x01"+bytes(6)+b"\xc0\x0c\x00\x01\x00\x01"):
            fallback = AsyncMock(side_effect=[OSError(), answer(q)])
            with patch.dict(mod, primary=AsyncMock(return_value=bad), dot=fallback):
                assert await resolver.resolve(q) == answer(q)
                assert [call.args[0] for call in fallback.await_args_list] == [19203, 19202]
        # A mismatched DoT response is discarded instead of cached or passed back to the TV.
        fallback = AsyncMock(side_effect=[answer(query("different.test")), answer(q, 3, 0)])
        with patch.dict(mod, primary=AsyncMock(side_effect=TimeoutError()), dot=fallback):
            assert await resolver.resolve(q) == answer(q, 3, 0)
        large = answer(q, 0, 40)
        with patch.dict(mod, primary=AsyncMock(side_effect=TimeoutError()), dot=AsyncMock(return_value=large)):
            truncated = await resolver.resolve(q)
            assert truncated[2] & 2 and truncated[6:12] == bytes(6)
            assert await resolver.resolve(q, tcp=True) == large
        with patch.dict(mod, primary=AsyncMock(return_value=answer(q, 2, 0)), dot=AsyncMock(side_effect=OSError())):
            assert await resolver.resolve(q) == answer(q, 2, 0)

        # A blocked primary must neither consume the peer's budget nor survive its win.
        started, cancelled = asyncio.Event(), asyncio.Event()
        async def slow_peer(port, *_):
            if port == 19203:
                started.set()
                try:
                    await asyncio.sleep(10)
                finally:
                    cancelled.set()
            assert port == 19202 and started.is_set()
            return answer(q)
        with patch.dict(mod, primary=AsyncMock(side_effect=TimeoutError()), dot=slow_peer):
            assert await asyncio.wait_for(resolver.resolve(q), 0.5) == answer(q)
            assert cancelled.is_set()

        for last in (None, 19205):
            async def blocked(port, *_):
                if port == last:
                    return answer(q)
                await asyncio.sleep(10)
            fallback = AsyncMock(side_effect=blocked)
            with patch.dict(mod, primary=AsyncMock(side_effect=TimeoutError()), dot=fallback, DOT_BUDGET=0.04):
                reply = await resolver.resolve(q)
                assert [call.args[0] for call in fallback.await_args_list] == [19203, 19202, 19204, 19205]
                assert reply == (answer(q) if last else answer(q, 2, 0))
        assert mod["PRIMARY_BUDGET"] + len(mod["DOT_TIERS"]) * mod["DOT_BUDGET"] < 4

        # Run normal and fallback-facing sockets locally with ordinary A, preserving upstream TCP/UDP.
        udp, _ = await asyncio.get_running_loop().create_datagram_endpoint(LocalUDP, local_addr=("127.0.0.1", 0))
        port = udp.get_extra_info("sockname")[1]
        server = await asyncio.start_server(local_tcp, "127.0.0.1", port)
        try:
            resolver.port = port
            for tcp in (False, True):
                assert await resolver.resolve(q, tcp=tcp) == answer(q)
            client_udp, _ = await asyncio.get_running_loop().create_datagram_endpoint(
                lambda: mod["UDP"](resolver), local_addr=("127.0.0.1", 0))
            client_tcp = await asyncio.start_server(lambda r, w: mod["tcp_client"](resolver, r, w), "127.0.0.1", 0)
            try:
                for tcp, port in ((False, client_udp.get_extra_info("sockname")[1]),
                                  (True, client_tcp.sockets[0].getsockname()[1])):
                    assert await mod["primary"]("127.0.0.1", port, q, tcp) == answer(q)
            finally:
                client_udp.close()
                client_tcp.close()
                await client_tcp.wait_closed()
        finally:
            udp.close()
            server.close()
            await server.wait_closed()


if __name__ == "__main__":
    asyncio.run(test())
    print("DNS relay regression checks passed")
