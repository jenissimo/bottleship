/** The protocols and services that the files "protocol" and "services" of Windows list. */
import { reject } from "./socket-guest";

export interface Listed {
    readonly name: string;
    readonly aliases: readonly string[];
    /** Of a service its port. */
    readonly number: number;
}
export interface Service extends Listed { readonly protocol: string }

const NO_DATA = 11004;

/** Name, number and aliases. */
const PROTOCOL_FILE = `
    ip 0 IP; icmp 1 ICMP; ggp 3 GGP; tcp 6 TCP; egp 8 EGP; pup 12 PUP; udp 17 UDP; hmp 20 HMP; xns-idp 22 XNS-IDP; rdp 27 RDP;
    ipv6 41 IPv6; ipv6-route 43 IPv6-Route; ipv6-frag 44 IPv6-Frag; esp 50 ESP; ah 51 AH; ipv6-icmp 58 IPv6-ICMP;
    ipv6-nonxt 59 IPv6-NoNxt; ipv6-opts 60 IPv6-Opts; rvd 66 RVD`;

/** Name, port, "t" for tcp or "u" for udp, and aliases. */
const SERVICE_FILE = `
    echo 7/tu; discard 9/tu sink null; systat 11/tu users; daytime 13/tu; qotd 17/tu quote; chargen 19/tu ttytst source;
    ftp-data 20/t; ftp 21/t; ssh 22/t; telnet 23/t; smtp 25/t mail; time 37/tu timserver; rlp 39/u resource; nameserver 42/tu name;
    nicname 43/t whois; domain 53/tu; bootps 67/u dhcps; bootpc 68/u dhcpc; tftp 69/u; gopher 70/t; finger 79/t;
    http 80/t www www-http; hosts2-ns 81/tu; kerberos 88/tu krb5 kerberos-sec; hostname 101/t hostnames; iso-tsap 102/t;
    rtelnet 107/t; pop2 109/t postoffice; pop3 110/t; sunrpc 111/tu rpcbind portmap; auth 113/t ident tap; uucp-path 117/t;
    sqlserv 118/t; nntp 119/t usenet; ntp 123/u; epmap 135/tu loc-srv; netbios-ns 137/tu nbname; netbios-dgm 138/u nbdatagram;
    netbios-ssn 139/t nbsession; imap 143/t imap4; sql-net 150/t; sqlsrv 156/t; pcmail-srv 158/t; snmp 161/u;
    snmptrap 162/u snmp-trap; print-srv 170/t; bgp 179/t; irc 194/t; ipx 213/u; rtsps 322/tu; mftp 349/tu; ldap 389/t;
    https 443/tu MCom; microsoft-ds 445/tu; kpasswd 464/tu; isakmp 500/u ike; crs 507/tu; exec 512/t; biff 512/u comsat; login 513/t;
    who 513/u whod; cmd 514/t shell; syslog 514/u; printer 515/t spooler; talk 517/u; ntalk 518/u; efs 520/t;
    router 520/u route routed; ulp 522/tu; timed 525/u timeserver; tempo 526/t newdate; irc-serv 529/tu; courier 530/t rpc;
    conference 531/t chat; netnews 532/t readnews; netwall 533/u; uucp 540/t uucpd; klogin 543/t; kshell 544/t krcmd;
    dhcpv6-client 546/tu; dhcpv6-server 547/tu; afpovertcp 548/tu; new-rwho 550/u new-who; rtsp 554/tu;
    remotefs 556/t rfs rfs_server; rmonitor 560/u rmonitord; monitor 561/u; nntps 563/tu snntp; whoami 565/tu; ms-shuttle 568/tu;
    ms-rome 569/tu; http-rpc-epmap 593/tu; hmmp-ind 612/tu; hmmp-op 613/tu; ldaps 636/t sldap; doom 666/tu; msexch-routing 691/tu;
    kerberos-adm 749/tu; kerberos-iv 750/u; mdbs_daemon 800/tu; ftps-data 989/t; ftps 990/t; telnets 992/t; imaps 993/t; ircs 994/t;
    pop3s 995/tu spop3; kpop 1109/t; nfsd-status 1110/t; nfsd-keepalive 1110/u; nfa 1155/tu; activesync 1034/t; phone 1167/u;
    opsmgr 1270/tu; ms-sql-s 1433/tu; ms-sql-m 1434/tu; ms-sna-server 1477/tu; ms-sna-base 1478/tu; wins 1512/tu;
    ingreslock 1524/t ingres; stt 1607/tu; l2tp 1701/u; pptconference 1711/tu; pptp 1723/t; msiccp 1731/tu; remote-winsock 1745/tu;
    ms-streaming 1755/tu; msmq 1801/tu; radius 1812/u; radacct 1813/u; msnp 1863/tu; ssdp 1900/tu; close-combat 1944/tu;
    nfsd 2049/u nfs; knetd 2053/t; mzap 2106/tu; qwave 2177/tu; directplay 2234/tu; ms-olap3 2382/tu; ms-olap4 2383/tu;
    ms-olap1 2393/tu; ms-olap2 2394/tu; ms-theater 2460/tu; wlbs 2504/tu; ms-v-worlds 2525/tu; sms-rcinfo 2701/tu; sms-xfer 2702/tu;
    sms-chat 2703/tu; sms-remctrl 2704/tu; msolap-ptp2 2725/tu; icslap 2869/tu; cifs 3020/tu; xbox 3074/tu; ms-dotnetster 3126/tu;
    ms-rule-engine 3132/tu; msft-gc 3268/tu; msft-gc-ssl 3269/tu; ms-cluster-net 3343/tu; ms-wbt-server 3389/tu; ms-la 3535/tu;
    pnrp-port 3540/tu; teredo 3544/tu; p2pgroup 3587/tu; ws-discovery 3702/ut; dvcprov-port 3776/tu; msfw-control 3847/t;
    msdts1 3882/t; sdp-portmapper 3935/tu; net-device 4350/tu; ipsec-msft 4500/tu; llmnr 5355/tu; wsd 5357/t; wsd 5358/t;
    rrac 5678/tu; dccm 5679/tu; ms-licensing 5720/tu; directplay8 6073/tu; ms-do 7680/tu; man 9535/t; rasadv 9753/tu;
    imip-channels 11320/tu; directplaysrvr 47624/tu`;

const entriesOf = (file: string): string[][] => file.trim().split(/;\s*/).map(entry => entry.split(" "));

const PROTOCOLS: readonly Listed[] = entriesOf(PROTOCOL_FILE).map(([name = "", number, ...aliases]) => ({ name, number: Number(number), aliases }));

const SERVICES: readonly Service[] = entriesOf(SERVICE_FILE).flatMap(([name = "", place = "", ...aliases]) => {
    const [port, protocols = ""] = place.split("/");
    return Array.from(protocols, letter => ({ name, number: Number(port), protocol: letter === "t" ? "tcp" : "udp", aliases }));
});

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

const isMeant = ({ name, aliases, number }: Listed, wanted: string | number): boolean =>
    typeof wanted === "number" ? number === wanted : same(name, wanted) || aliases.some(alias => same(alias, wanted));

export const findProtocol = (wanted: string | number): Listed => PROTOCOLS.find(entry => isMeant(entry, wanted)) ?? reject(NO_DATA);

/** Of every protocol unless one is given. */
export const findServices = (wanted: string | number, protocol = ""): Service[] =>
    SERVICES.filter(entry => isMeant(entry, wanted) && (!protocol || same(entry.protocol, protocol)));

export const findService = (wanted: string | number, protocol?: string): Service => findServices(wanted, protocol)[0] ?? reject(NO_DATA);
